import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sermonJobDetailSchema, type SermonJob, type SermonJobDetail, type SermonResult } from "@firman/contracts";
import { config } from "./config.js";

const ACTIVE_STATUSES = new Set<SermonJob["status"]>([
  "uploaded",
  "preparing_audio",
  "transcribing",
  "classifying",
  "summarizing",
]);

export const directories = {
  root: config.dataDirectory,
  jobs: join(config.dataDirectory, "jobs"),
  audio: join(config.dataDirectory, "audio"),
  processed: join(config.dataDirectory, "processed"),
};

export async function initializeStore() {
  await Promise.all(Object.values(directories).map((directory) => mkdir(directory, { recursive: true })));
}

function jobPath(id: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(id)) throw new Error("ID job tidak valid.");
  return join(directories.jobs, `${id}.json`);
}

async function writeDetail(detail: SermonJobDetail) {
  const target = jobPath(detail.job.id);
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(detail, null, 2), { mode: 0o600 });
  await rename(temporary, target);
}

export async function createJob(job: SermonJob) {
  await writeDetail({ job, result: null });
}

export async function getJob(id: string): Promise<SermonJobDetail | null> {
  try {
    const raw = JSON.parse(await readFile(jobPath(id), "utf8")) as {
      job?: { analysisProvider?: string };
      result?: { summary?: { title?: string } } | null;
    };
    // Migrasi hasil simulasi yang dibuat sebelum field provider ditambahkan.
    if (raw.job && !raw.job.analysisProvider && raw.result?.summary?.title === "Hasil Simulasi Khotbah") {
      raw.job.analysisProvider = "mock";
    }
    return sermonJobDetailSchema.parse(raw);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

export async function listJobs(ownerId?: string | null): Promise<SermonJob[]> {
  const files = (await readdir(directories.jobs)).filter((file) => file.endsWith(".json"));
  const details = await Promise.all(files.map((file) => getJob(file.slice(0, -5))));
  return details
    .filter((detail): detail is SermonJobDetail => detail !== null)
    .map((detail) => detail.job)
    .filter((job) => ownerId === undefined || job.ownerId === ownerId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function countActiveJobsForOwner(ownerId: string | null): Promise<number> {
  const jobs = await listJobs(ownerId);
  return jobs.filter((job) => ACTIVE_STATUSES.has(job.status)).length;
}

export async function updateJob(id: string, patch: Partial<Omit<SermonJob, "id" | "createdAt">>) {
  const detail = await getJob(id);
  if (!detail) throw new Error(`Job ${id} tidak ditemukan.`);
  detail.job = { ...detail.job, ...patch, updatedAt: new Date().toISOString() };
  await writeDetail(detail);
  return detail.job;
}

export async function resetJobForRetry(id: string) {
  const detail = await getJob(id);
  if (!detail) throw new Error(`Job ${id} tidak ditemukan.`);
  detail.result = null;
  detail.job = {
    ...detail.job,
    status: "uploaded",
    progress: 5,
    reviewStatus: "pending",
    approvedAt: null,
    error: null,
    updatedAt: new Date().toISOString(),
  };
  await writeDetail(detail);
  return detail.job;
}

export async function saveResult(id: string, result: SermonResult) {
  const detail = await getJob(id);
  if (!detail) throw new Error(`Job ${id} tidak ditemukan.`);
  detail.result = result;
  detail.job = { ...detail.job, status: "ready_for_review", progress: 100, reviewStatus: "pending", approvedAt: null, updatedAt: new Date().toISOString() };
  await writeDetail(detail);
}

export async function findAudioPath(id: string) {
  jobPath(id); // Validasi sebelum menggunakan ID sebagai prefix file.
  const match = (await readdir(directories.audio)).find((file) => file.startsWith(`${id}.`));
  return match ? join(directories.audio, match) : null;
}

export async function deleteJob(id: string) {
  const detail = await getJob(id);
  if (!detail) return false;
  const candidates = await Promise.all([
    readdir(directories.audio),
    readdir(directories.processed),
  ]);
  await Promise.all([
    unlink(jobPath(id)),
    ...candidates.flatMap((files, directoryIndex) => files
      .filter((file) => file.startsWith(`${id}.`))
      .map((file) => unlink(join(directoryIndex === 0 ? directories.audio : directories.processed, file)))),
  ]);
  return true;
}

/** Remove expired jobs and orphaned audio/processed files older than ttlHours. */
export async function purgeExpiredJobs(ttlHours: number, isActive?: (id: string) => boolean): Promise<number> {
  if (ttlHours <= 0) return 0;
  const cutoff = Date.now() - ttlHours * 3_600_000;
  const files = (await readdir(directories.jobs)).filter((file) => file.endsWith(".json"));
  let purged = 0;

  for (const file of files) {
    const id = file.slice(0, -5);
    if (isActive?.(id)) continue;
    const detail = await getJob(id).catch(() => null);
    if (!detail) continue;
    const timestamp = Date.parse(detail.job.updatedAt || detail.job.createdAt);
    if (Number.isFinite(timestamp) && timestamp < cutoff) {
      if (await deleteJob(id)) purged += 1;
    }
  }
  return purged;
}
