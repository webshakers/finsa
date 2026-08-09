import { join } from "node:path";
import { config } from "./config.js";
import { normalizeAudio, removeIfPresent } from "./audio.js";
import { analyzeSermon } from "./gemini.js";
import { directories, getJob, saveResult, updateJob } from "./store.js";

const running = new Set<string>();
const queued = new Set<string>();
const queue: Array<{ id: string; inputPath: string }> = [];

export function enqueueJob(id: string, inputPath: string) {
  if (running.has(id) || queued.has(id)) return;
  queued.add(id);
  queue.push({ id, inputPath });
  setImmediate(pumpQueue);
}

function pumpQueue() {
  while (running.size < config.maxConcurrentJobs && queue.length > 0) {
    const next = queue.shift();
    if (!next) return;
    queued.delete(next.id);
    running.add(next.id);
    void processJob(next.id, next.inputPath).finally(() => {
      running.delete(next.id);
      pumpQueue();
    });
  }
}

export async function processJob(id: string, inputPath: string) {
  const processedPath = join(directories.processed, `${id}.flac`);
  try {
    const detail = await getJob(id);
    if (!detail) throw new Error("Job tidak ditemukan.");
    await updateJob(id, { status: "preparing_audio", progress: 15, error: null });
    await normalizeAudio(inputPath, processedPath);
    await updateJob(id, { status: "transcribing", progress: 40 });
    const result = await analyzeSermon(processedPath, detail.job.speakerHint);
    await updateJob(id, { status: "summarizing", progress: 90 });
    await saveResult(id, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Pemrosesan gagal.";
    await updateJob(id, { status: "failed", error: message }).catch(() => undefined);
  } finally {
    await removeIfPresent(processedPath).catch(() => undefined);
    // Audio asli dipertahankan sampai pengguna menyetujui hasil. Ini memberi
    // kesempatan untuk retry bila transkripsi panjang tidak lengkap.
  }
}
