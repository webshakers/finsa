import { join } from "node:path";
import { config } from "./config.js";
import { normalizeAudio, removeIfPresent } from "./audio.js";
import { analyzeSermon } from "./gemini.js";
import { directories, getJob, saveResult, updateJob } from "./store.js";
import { webstringController } from "./webstring.js";

const running = new Set<string>();
const queued = new Set<string>();
const queue: Array<{ id: string; inputPath: string }> = [];
let lastGeminiStartAt = 0;

export function getQueueStats() {
  return {
    runningCount: running.size,
    queuedCount: queue.length,
    totalPending: running.size + queue.length,
  };
}

export function isJobActiveInWorker(id: string): boolean {
  return running.has(id) || queued.has(id);
}

async function waitForGeminiPacing() {
  if (config.aiProvider === "mock" || config.minGeminiIntervalMs <= 0) return;
  const elapsed = Date.now() - lastGeminiStartAt;
  if (elapsed < config.minGeminiIntervalMs) {
    await new Promise((resolve) => setTimeout(resolve, config.minGeminiIntervalMs - elapsed));
  }
  lastGeminiStartAt = Date.now();
}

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

function formatProcessingError(error: unknown): string {
  if (error && typeof error === "object") {
    if ("timedOut" in error && error.timedOut === true) {
      return "Pemrosesan audio melewati batas waktu. Coba unggah audio yang lebih singkat atau ukuran lebih kecil.";
    }
    if ("code" in error && error.code === "ENOENT") {
      return "FFmpeg tidak ditemukan di server. Hubungi administrator server.";
    }
    if ("code" in error && error.code === "ENOSPC") {
      return "Penyimpanan server sementara penuh. Silakan coba lagi nanti.";
    }
  }
  const rawMessage = error instanceof Error ? error.message : "";
  if (rawMessage && !rawMessage.includes("/") && !rawMessage.includes("\\") && rawMessage.length <= 200) {
    return rawMessage;
  }
  return "Audio gagal diproses. Pastikan berkas audio valid dan tidak rusak.";
}

export async function processJob(id: string, inputPath: string) {
  const processedPath = join(directories.processed, `${id}.flac`);
  try {
    const detail = await getJob(id);
    if (!detail) throw new Error("Job tidak ditemukan.");
    await updateJob(id, { status: "preparing_audio", progress: 15, error: null });
    await normalizeAudio(inputPath, processedPath);
    await waitForGeminiPacing();
    await updateJob(id, { status: "transcribing", progress: 30 });
    const result = await analyzeSermon(processedPath, detail.job.speakerHint, async (status, progress) => {
      await updateJob(id, { status, progress });
    });
    await updateJob(id, { status: "summarizing", progress: 95 });
    await saveResult(id, result);
    webstringController.recordJobSucceeded();
    // Hapus audio asli setelah sukses (kecuali retensi diaktifkan) untuk menjaga privasi dan kapasitas disk.
    if (!config.retainOriginalAudio && detail.job.analysisProvider === "gemini") {
      await removeIfPresent(inputPath).catch(() => undefined);
    }
  } catch (error) {
    console.error(`Pemrosesan job ${id} gagal:`, error);
    const userMessage = formatProcessingError(error);
    webstringController.recordJobFailed(id, userMessage, error);
    await updateJob(id, { status: "failed", error: userMessage }).catch(() => undefined);
  } finally {
    await removeIfPresent(processedPath).catch(() => undefined);
  }
}
