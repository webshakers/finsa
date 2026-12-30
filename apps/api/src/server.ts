import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, extname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import type { SermonJob } from "@firman/contracts";
import { createJobFieldsSchema } from "@firman/contracts";
import { config } from "./config.js";
import { removeIfPresent, validateAudioHeader } from "./audio.js";
import {
  countActiveJobsForOwner,
  createJob,
  deleteJob,
  directories,
  findAudioPath,
  getJob,
  initializeStore,
  listJobs,
  purgeExpiredJobs,
  resetJobForRetry,
  updateJob,
} from "./store.js";
import { enqueueJob, getQueueStats, isJobActiveInWorker } from "./worker.js";
import { webstringAgent, webstringController } from "./webstring.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uploadHistory = new Map<string, number[]>();
const webDistDirectory = resolve(fileURLToPath(new URL("../../web/dist", import.meta.url)));
const webIndexPath = join(webDistDirectory, "index.html");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

declare module "fastify" {
  interface FastifyRequest {
    ownerId: string | null;
  }
}

function pruneUploadHistory(now: number) {
  const oneHourAgo = now - 3_600_000;
  for (const [key, timestamps] of uploadHistory) {
    const recent = timestamps.filter((ts) => ts > oneHourAgo);
    if (recent.length === 0) uploadHistory.delete(key);
    else uploadHistory.set(key, recent);
  }
}

function getRecentUploadCount(key: string): number {
  const now = Date.now();
  const oneHourAgo = now - 3_600_000;
  const recent = (uploadHistory.get(key) ?? []).filter((ts) => ts > oneHourAgo);
  if (recent.length === 0) uploadHistory.delete(key);
  else uploadHistory.set(key, recent);
  return recent.length;
}

function recordUpload(key: string) {
  const now = Date.now();
  if (uploadHistory.size > 5_000) pruneUploadHistory(now);
  const oneHourAgo = now - 3_600_000;
  const recent = (uploadHistory.get(key) ?? []).filter((ts) => ts > oneHourAgo);
  recent.push(now);
  uploadHistory.set(key, recent);
}

function sanitizeFileName(rawName: string | undefined): string {
  const base = basename(rawName ?? "recording.webm").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return (base || "recording.webm").slice(0, 120);
}

const app = Fastify({ logger: true, trustProxy: config.trustProxy });
export { app };
webstringController.setQueueStatsProvider(getQueueStats);
webstringController.setLogger({
  log: (message) => app.log.info(message),
  warn: (message) => app.log.warn(message),
});
await initializeStore();
await purgeExpiredJobs(config.jobTtlHours, isJobActiveInWorker);

const cleanupTimer = config.jobTtlHours > 0
  ? setInterval(() => {
    void purgeExpiredJobs(config.jobTtlHours, isJobActiveInWorker).catch((error) => {
      app.log.error(error, "Gagal membersihkan job kedaluwarsa");
      webstringController.reportEvent({
        type: "JOB_CLEANUP_FAILED",
        severity: "medium",
        title: "Pembersihan Job Kedaluwarsa Gagal",
        description: error instanceof Error ? error.message : String(error),
      });
    });
  }, 30 * 60_000)
  : null;
cleanupTimer?.unref();
app.addHook("onClose", async () => {
  if (cleanupTimer) clearInterval(cleanupTimer);
  await webstringAgent.stop({
    flush: true,
    timeoutMs: 1500,
    reason: "API server shutting down",
  });
});

await app.register(cors, {
  origin: config.webOrigin,
  credentials: true,
});
await app.register(helmet, {
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "https://fonts.googleapis.com", "'unsafe-inline'"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      mediaSrc: ["'self'", "blob:"],
      imgSrc: ["'self'", "data:"],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
    },
  },
});
await app.register(rateLimit, { max: 120, timeWindow: "1 minute" });
await app.register(cookie, { secret: config.sessionSecret });
await app.register(multipart, {
  limits: {
    files: 1,
    fields: 10,
    fieldSize: 8 * 1024,
    fileSize: config.maxUploadMb * 1024 * 1024,
  },
});

app.decorateRequest("ownerId", null);

app.addHook("onRequest", async (request, reply) => {
  const pathname = request.url.split("?")[0] ?? "/";
  if (!pathname.startsWith("/api/") || pathname === "/api/auth/login" || pathname === "/api/auth/logout") {
    return;
  }

  if (config.adminPassword) {
    const session = request.cookies.firman_session;
    const unsigned = session ? request.unsignCookie(session) : null;
    if (unsigned?.valid && unsigned.value === "authorized") return;
    return reply.code(401).send({ message: "Silakan masuk untuk mengakses rekaman." });
  }

  const rawClientCookie = request.cookies.firman_client;
  const unsignedClient = rawClientCookie ? request.unsignCookie(rawClientCookie) : null;
  if (unsignedClient?.valid && UUID_PATTERN.test(unsignedClient.value)) {
    request.ownerId = unsignedClient.value;
    return;
  }

  const freshOwnerId = randomUUID();
  request.ownerId = freshOwnerId;
  reply.setCookie("firman_client", freshOwnerId, {
    path: "/",
    httpOnly: true,
    sameSite: "strict",
    secure: config.isProduction,
    signed: true,
    maxAge: 60 * 60 * 24 * 30,
  });
});

app.addHook("preValidation", async (request, reply) => {
  const params = request.params as { id?: unknown } | null;
  if (params?.id !== undefined && (typeof params.id !== "string" || !UUID_PATTERN.test(params.id))) {
    return reply.code(400).send({ message: "ID job tidak valid." });
  }
});

app.post<{ Body: { password?: unknown } }>("/api/auth/login", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
  if (!config.adminPassword) return { authenticated: true };
  if (typeof request.body?.password !== "string") {
    return reply.code(400).send({ message: "Format kata sandi tidak valid." });
  }
  const expected = createHash("sha256").update(config.adminPassword).digest();
  const received = createHash("sha256").update(request.body.password).digest();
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

app.get("/api/limits", async () => ({
  maxUploadMb: config.maxUploadMb,
  maxActiveJobsPerUser: config.maxActiveJobsPerUser,
  maxQueuedJobs: config.maxQueuedJobs,
  maxUploadsPerHour: config.maxUploadsPerHour,
  jobTtlHours: config.jobTtlHours,
  activeOrQueuedJobs: getQueueStats().totalPending,
}));

app.get("/api/jobs", async (request) => {
  const ownerFilter = config.adminPassword ? undefined : request.ownerId;
  return { jobs: await listJobs(ownerFilter) };
});

app.get<{ Params: { id: string } }>("/api/jobs/:id", async (request, reply) => {
  const detail = await getJob(request.params.id);
  if (!detail || (!config.adminPassword && detail.job.ownerId !== request.ownerId)) {
    return reply.code(404).send({ message: "Rekaman tidak ditemukan." });
  }
  return detail;
});

app.post<{ Params: { id: string } }>("/api/jobs/:id/retry", { config: { rateLimit: { max: 4, timeWindow: "1 minute" } } }, async (request, reply) => {
  const detail = await getJob(request.params.id);
  if (!detail || (!config.adminPassword && detail.job.ownerId !== request.ownerId)) {
    return reply.code(404).send({ message: "Rekaman tidak ditemukan." });
  }
  if (detail.job.status !== "failed" && detail.job.status !== "ready_for_review") {
    return reply.code(409).send({ message: "Pekerjaan masih diproses." });
  }
  if (getQueueStats().totalPending >= config.maxQueuedJobs) {
    reply.header("Retry-After", "60");
    return reply.code(429).send({ message: "Antrean pemrosesan sedang penuh. Silakan coba beberapa saat lagi." });
  }
  if (!config.adminPassword && await countActiveJobsForOwner(request.ownerId) >= config.maxActiveJobsPerUser) {
    return reply.code(429).send({
      message: `Maksimal ${config.maxActiveJobsPerUser} rekaman diproses bersamaan per pengguna. Tunggu proses lain selesai.`,
    });
  }
  const audioPath = await findAudioPath(detail.job.id);
  if (!audioPath) return reply.code(410).send({ message: "Audio asli sudah tidak tersedia. Silakan unggah ulang." });
  const job = await resetJobForRetry(detail.job.id);
  enqueueJob(job.id, audioPath);
  return reply.code(202).send({ job });
});

app.delete<{ Params: { id: string } }>("/api/jobs/:id", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
  const detail = await getJob(request.params.id);
  if (!detail || (!config.adminPassword && detail.job.ownerId !== request.ownerId)) {
    return reply.code(404).send({ message: "Rekaman tidak ditemukan." });
  }
  await deleteJob(request.params.id);
  return reply.code(204).send();
});

app.post("/api/jobs", { config: { rateLimit: { max: 6, timeWindow: "1 minute" } } }, async (request, reply) => {
  if (getQueueStats().totalPending >= config.maxQueuedJobs) {
    reply.header("Retry-After", "60");
    return reply.code(429).send({ message: "Antrean pemrosesan sedang penuh. Silakan coba lagi beberapa menit lagi." });
  }

  const quotaKey = request.ownerId ?? request.ip;
  const ipQuotaKey = `ip:${request.ip}`;
  if (!config.adminPassword) {
    if (await countActiveJobsForOwner(request.ownerId) >= config.maxActiveJobsPerUser) {
      return reply.code(429).send({
        message: `Maksimal ${config.maxActiveJobsPerUser} rekaman dapat diproses bersamaan. Tunggu proses yang berjalan selesai.`,
      });
    }
    if (getRecentUploadCount(quotaKey) >= config.maxUploadsPerHour || getRecentUploadCount(ipQuotaKey) >= config.maxUploadsPerHour * 3) {
      reply.header("Retry-After", "300");
      return reply.code(429).send({
        message: `Batas pemakaian sementara tercapai (maksimal ${config.maxUploadsPerHour} rekaman per jam). Silakan coba lagi nanti.`,
      });
    }
  }

  const id = randomUUID();
  const fields: Record<string, string> = {};
  let originalFileName = "recording.webm";
  let receivedBytes = 0;
  let audioPath: string | null = null;

  try {
    for await (const part of request.parts()) {
      if (part.type === "file") {
        const mime = part.mimetype.toLowerCase();
        if (!mime.startsWith("audio/") && mime !== "video/webm") {
          part.file.resume();
          return reply.code(415).send({ message: "Format berkas harus berupa audio." });
        }
        originalFileName = sanitizeFileName(part.filename);
        const extension = mime.includes("flac") ? "flac"
          : mime.includes("mpeg") || mime.includes("mp3") ? "mp3"
          : mime.includes("ogg") ? "ogg"
          : mime.includes("wav") ? "wav"
          : mime.includes("mp4") || mime.includes("aac") ? "m4a"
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
      if (audioPath) await removeIfPresent(audioPath);
      return reply.code(400).send({ message: "Berkas audio wajib disertakan." });
    }

    if (!await validateAudioHeader(audioPath)) {
      await removeIfPresent(audioPath);
      audioPath = null;
      return reply.code(415).send({ message: "Berkas tidak dikenali sebagai format audio yang valid." });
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
      ownerId: config.adminPassword ? null : request.ownerId,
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
    if (!config.adminPassword) {
      recordUpload(quotaKey);
      recordUpload(ipQuotaKey);
    }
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
    else {
      await updateJob(job.id, { status: "failed", error: "Audio tidak ditemukan setelah server dimulai ulang." });
      webstringController.reportEvent({
        type: "ORPHANED_JOB_FAILED",
        severity: "medium",
        title: "Audio Job Hilang Setelah Restart",
        description: `Job ${job.id} ditandai gagal karena berkas audio tidak ditemukan setelah server dimulai ulang.`,
        details: { jobId: job.id, previousStatus: job.status },
      });
    }
  }
}

app.setNotFoundHandler(async (request, reply) => {
  const pathname = request.url.split("?")[0] ?? "/";
  if (pathname.startsWith("/api/") || (request.method !== "GET" && request.method !== "HEAD") || !existsSync(webIndexPath)) {
    return reply.code(404).send({ message: "Rute tidak ditemukan." });
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    return reply.code(400).send({ message: "URL tidak valid." });
  }
  if (decodedPath.includes("\0")) {
    return reply.code(400).send({ message: "URL tidak valid." });
  }

  const relativePath = decodedPath.replace(/^\/+/, "");
  const candidate = relativePath ? resolve(webDistDirectory, relativePath) : webIndexPath;
  if (candidate !== webDistDirectory && !candidate.startsWith(webDistDirectory + sep)) {
    return reply.code(403).send({ message: "Akses ditolak." });
  }

  let targetFile: string | null = null;
  const candidateStat = await stat(candidate).catch(() => null);
  if (candidateStat?.isFile()) {
    targetFile = candidate;
  } else if (!pathname.startsWith("/assets/") && !extname(relativePath)) {
    targetFile = webIndexPath;
  }

  if (!targetFile) {
    return reply.code(404).send({ message: "Berkas tidak ditemukan." });
  }

  const extension = extname(targetFile).toLowerCase();
  reply.type(MIME_TYPES[extension] ?? "application/octet-stream");
  reply.header(
    "Cache-Control",
    targetFile === webIndexPath ? "no-cache" : "public, max-age=31536000, immutable",
  );
  return reply.send(createReadStream(targetFile));
});

app.setErrorHandler((error, request, reply) => {
  app.log.error(error);
  const knownError = error instanceof Error ? error : new Error("Unknown server error");
  const statusCode = "statusCode" in knownError && typeof knownError.statusCode === "number"
    ? knownError.statusCode
    : 500;
  const status = statusCode < 500 ? statusCode : 500;
  if (status === 500) {
    webstringController.reportEvent({
      type: "SERVER_ERROR",
      severity: "high",
      title: "Unhandled API Server Error",
      description: knownError.message || "Unexpected internal server error",
      details: {
        method: request.method,
        url: request.url.split("?")[0] ?? "/",
      },
    });
  }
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
  webstringAgent.start();
}
