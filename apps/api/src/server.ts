import { randomUUID } from "node:crypto";
import { createHash, timingSafeEqual } from "node:crypto";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { join } from "node:path";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import type { SermonJob } from "@firman/contracts";
import { createJobFieldsSchema, sermonSummarySchema } from "@firman/contracts";
import { config } from "./config.js";
import { removeIfPresent } from "./audio.js";
import { approveJob, createJob, deleteJob, directories, findAudioPath, getJob, initializeStore, listJobs, resetJobForRetry, updateJob, updateSummary } from "./store.js";
import { enqueueJob } from "./worker.js";
import { sendWhatsAppText } from "./whatsapp.js";

const app = Fastify({ logger: true });
export { app };
await initializeStore();

await app.register(cors, {
  origin: config.webOrigin,
  credentials: true,
});
await app.register(helmet, { contentSecurityPolicy: false });
await app.register(rateLimit, { max: 120, timeWindow: "1 minute" });
await app.register(cookie, { secret: config.sessionSecret || "development-session-secret-not-for-production" });
await app.register(multipart, {
  limits: { files: 1, fileSize: config.maxUploadMb * 1024 * 1024 },
});

app.addHook("onRequest", async (request, reply) => {
  if (!config.adminPassword || request.url === "/health" || request.url === "/api/auth/login") return;
  const session = request.cookies.firman_session;
  if (session && request.unsignCookie(session).valid && request.unsignCookie(session).value === "authorized") return;
  return reply.code(401).send({ message: "Silakan masuk untuk mengakses rekaman." });
});

app.addHook("preValidation", async (request, reply) => {
  const params = request.params as { id?: unknown } | null;
  if (params?.id !== undefined && (typeof params.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(params.id))) {
    return reply.code(400).send({ message: "ID job tidak valid." });
  }
});

app.post<{ Body: { password?: string } }>("/api/auth/login", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
  if (!config.adminPassword) return { authenticated: true };
  const expected = createHash("sha256").update(config.adminPassword).digest();
  const received = createHash("sha256").update(request.body?.password ?? "").digest();
  if (!timingSafeEqual(expected, received)) return reply.code(401).send({ message: "Kata sandi salah." });
  reply.setCookie("firman_session", "authorized", {
    path: "/",
    httpOnly: true,
    sameSite: "strict",
    secure: config.isProduction,
    signed: true,
    maxAge: 60 * 60 * 24 * 7,
  });
  return { authenticated: true };
});

app.post("/api/auth/logout", async (_request, reply) => {
  reply.clearCookie("firman_session", { path: "/" });
  return { authenticated: false };
});

app.get("/health", async () => ({ status: "ok", service: "firman-api" }));

app.get("/api/jobs", async () => ({ jobs: await listJobs() }));

app.get<{ Params: { id: string } }>("/api/jobs/:id", async (request, reply) => {
  const detail = await getJob(request.params.id);
  if (!detail) return reply.code(404).send({ message: "Rekaman tidak ditemukan." });
  return detail;
});

app.post<{ Params: { id: string } }>("/api/jobs/:id/retry", async (request, reply) => {
  const detail = await getJob(request.params.id);
  if (!detail) return reply.code(404).send({ message: "Rekaman tidak ditemukan." });
  if (detail.job.reviewStatus === "approved" || (detail.job.status !== "failed" && detail.job.status !== "ready_for_review")) {
    return reply.code(409).send({ message: "Pekerjaan masih diproses atau sudah disetujui." });
  }
  const audioPath = await findAudioPath(detail.job.id);
  if (!audioPath) return reply.code(410).send({ message: "Audio asli sudah tidak tersedia. Silakan unggah ulang." });
  const job = await resetJobForRetry(detail.job.id);
  enqueueJob(job.id, audioPath);
  return reply.code(202).send({ job });
});

app.delete<{ Params: { id: string } }>("/api/jobs/:id", async (request, reply) => {
  const deleted = await deleteJob(request.params.id);
  if (!deleted) return reply.code(404).send({ message: "Rekaman tidak ditemukan." });
  return reply.code(204).send();
});

app.patch<{ Params: { id: string }; Body: unknown }>("/api/jobs/:id/summary", async (request, reply) => {
  const parsed = sermonSummarySchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ message: "Format rangkuman tidak valid.", issues: parsed.error.issues });
  try {
    return await updateSummary(request.params.id, parsed.data);
  } catch (error) {
    return reply.code(409).send({ message: error instanceof Error ? error.message : "Rangkuman gagal disimpan." });
  }
});

app.post<{ Params: { id: string } }>("/api/jobs/:id/approve", async (request, reply) => {
  try {
    return await approveJob(request.params.id);
  } catch (error) {
    return reply.code(409).send({ message: error instanceof Error ? error.message : "Rangkuman gagal disetujui." });
  }
});

app.post<{ Params: { id: string }; Body: { destination?: string } }>("/api/jobs/:id/share/whatsapp", async (request, reply) => {
  const destination = request.body?.destination?.replace(/[^0-9]/g, "") ?? "";
  if (!destination) return reply.code(400).send({ message: "Nomor tujuan WhatsApp wajib diisi dengan kode negara." });
  const detail = await getJob(request.params.id);
  if (!detail?.result) return reply.code(404).send({ message: "Rangkuman belum tersedia." });
  if (detail.job.reviewStatus !== "approved") return reply.code(409).send({ message: "Rangkuman harus disetujui sebelum dikirim." });
  const messageId = await sendWhatsAppText(destination, detail.result.summary.whatsappText);
  await updateJob(detail.job.id, { sharedAt: new Date().toISOString() });
  return { messageId };
});

app.post("/api/jobs", async (request, reply) => {
  const id = randomUUID();
  const fields: Record<string, string> = {};
  let originalFileName = "recording.webm";
  let receivedBytes = 0;
  let audioPath: string | null = null;

  try {
    for await (const part of request.parts()) {
      if (part.type === "file") {
        if (!part.mimetype.startsWith("audio/")) {
          part.file.resume();
          return reply.code(415).send({ message: "Format berkas harus berupa audio." });
        }
        originalFileName = part.filename;
        const extension = part.mimetype.includes("flac") ? "flac"
          : part.mimetype.includes("mpeg") || part.mimetype.includes("mp3") ? "mp3"
          : part.mimetype.includes("ogg") ? "ogg"
          : part.mimetype.includes("wav") ? "wav"
          : part.mimetype.includes("mp4") || part.mimetype.includes("aac") ? "m4a"
          : "webm";
        audioPath = join(directories.audio, `${id}.${extension}`);
        part.file.on("data", (chunk: Buffer) => { receivedBytes += chunk.length; });
        await pipeline(part.file, createWriteStream(audioPath, { mode: 0o600, flags: "wx" }));
        if (part.file.truncated) {
          await removeIfPresent(audioPath);
          audioPath = null;
          return reply.code(413).send({ message: `Ukuran audio melebihi batas ${config.maxUploadMb} MB.` });
        }
      } else {
        fields[part.fieldname] = String(part.value);
      }
    }

    if (!audioPath || receivedBytes === 0) {
      return reply.code(400).send({ message: "Berkas audio wajib disertakan." });
    }

    const now = new Date().toISOString();
    const parsedFields = createJobFieldsSchema.safeParse({
      title: fields.title?.trim() || "Khotbah tanpa judul",
      serviceDate: fields.serviceDate || now.slice(0, 10),
      speakerHint: fields.speakerHint?.trim() || null,
    });
    if (!parsedFields.success) {
      await removeIfPresent(audioPath);
      audioPath = null;
      return reply.code(400).send({ message: "Metadata ibadah tidak valid.", issues: parsedFields.error.issues });
    }
    const job: SermonJob = {
      id,
      ...parsedFields.data,
      originalFileName,
      status: "uploaded",
      progress: 5,
      createdAt: now,
      updatedAt: now,
      reviewStatus: "pending",
      approvedAt: null,
      sharedAt: null,
      analysisProvider: config.aiProvider,
      error: null,
    };

    await createJob(job);
    enqueueJob(job.id, audioPath);
    return reply.code(201).send({ job });
  } catch (error) {
    if (audioPath) await removeIfPresent(audioPath).catch(() => undefined);
    throw error;
  }
});

for (const job of await listJobs()) {
  if (["uploaded", "preparing_audio", "transcribing", "classifying", "summarizing"].includes(job.status)) {
    const audioPath = await findAudioPath(job.id);
    if (audioPath) enqueueJob(job.id, audioPath);
    else await updateJob(job.id, { status: "failed", error: "Audio tidak ditemukan setelah server dimulai ulang." });
  }
}

app.setErrorHandler((error, _request, reply) => {
  app.log.error(error);
  const knownError = error instanceof Error ? error : new Error("Unknown server error");
  const statusCode = "statusCode" in knownError && typeof knownError.statusCode === "number"
    ? knownError.statusCode
    : 500;
  const status = statusCode < 500 ? statusCode : 500;
  reply.code(status).send({
    message: status === 500 ? "Terjadi kesalahan pada server." : knownError.message,
  });
});

if (process.env.FIRMAN_NO_LISTEN !== "true") {
  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, "Menutup API server");
    await app.close();
  };
  if (process.env.FIRMAN_MANAGED_DEV !== "true") {
    process.once("SIGINT", () => void shutdown("SIGINT"));
    process.once("SIGTERM", () => void shutdown("SIGTERM"));
  }
  await app.listen({ port: config.port, host: "0.0.0.0" });
}
