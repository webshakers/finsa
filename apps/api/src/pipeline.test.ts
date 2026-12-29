import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { execa } from "execa";
import type { SermonJob } from "@firman/contracts";

const testDirectory = await mkdtemp(join(tmpdir(), "firman-pipeline-"));
process.env.DATA_DIR = testDirectory;
process.env.AI_PROVIDER = "mock";
process.env.RETAIN_ORIGINAL_AUDIO = "false";

const store = await import("./store.js");
const { resolveFfmpegExecutable } = await import("./audio.js");
const { processJob } = await import("./worker.js");
const { ensureFormattedWhatsAppText, sermonResultSchema } = await import("@firman/contracts");

after(async () => {
  await rm(testDirectory, { recursive: true, force: true });
});

test("pipeline mock mencapai review tetapi mempertahankan audio asli", async () => {
  await store.initializeStore();
  const id = randomUUID();
  const audioPath = join(store.directories.audio, `${id}.wav`);
  await execa(resolveFfmpegExecutable(), [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=0.2", audioPath,
  ]);

  const now = new Date().toISOString();
  const job: SermonJob = {
    id,
    ownerId: null,
    title: "Integration test",
    serviceDate: "2026-08-09",
    speakerHint: null,
    originalFileName: "test.wav",
    status: "uploaded",
    progress: 5,
    createdAt: now,
    updatedAt: now,
    reviewStatus: "pending",
    approvedAt: null,
    sharedAt: null,
    analysisProvider: "mock",
    error: null,
  };
  await store.createJob(job);
  await processJob(id, audioPath);

  const detail = await store.getJob(id);
  assert.equal(detail?.job.status, "ready_for_review");
  assert.equal(detail?.job.progress, 100);
  assert.equal(detail?.job.reviewStatus, "pending");
  assert.ok(detail?.result);
  sermonResultSchema.parse(detail?.result);
  assert.equal(await store.findAudioPath(id), audioPath);
});

test("delete menghapus seluruh job dan audionya", async () => {
  const jobs = await store.listJobs();
  const id = jobs[0]?.id;
  assert.ok(id);

  assert.equal(await store.deleteJob(id), true);
  assert.equal(await store.getJob(id), null);
});

test("format WhatsApp menghasilkan baris baru dan bullet rapi untuk teks satu baris", () => {
  const baseSummary = {
    title: "Jangan Khawatir",
    mainTheme: "Tuhan memelihara umat-Nya.",
    keyPoints: [
      { point: "Poin satu", explanation: "Penjelasan satu.", sourceTimestamps: ["00:35", "03:11"] },
      { point: "Poin dua", explanation: "Penjelasan dua.", sourceTimestamps: ["05:01"] },
    ],
    scriptureReferences: [{ reference: "Filipi 4:6", explicitlyMentioned: true }],
    practicalApplications: ["Berdoa sebelum bertindak."],
    closingMessage: "Amin.",
    whatsappText: "*Jangan Khawatir* *Tema:* Tuhan memelihara. - *Poin satu:* Penjelasan satu.",
    uncertainClaims: [],
  };

  const formatted = ensureFormattedWhatsAppText(baseSummary);
  assert.match(formatted, /\*Ringkasan Khotbah: Jangan Khawatir\*\n\n\*Tema Utama:\*\n/);
  assert.match(formatted, /\n- \*Poin satu:\* Penjelasan satu\. \(00:35, 03:11\)\n/);
  assert.match(formatted, /\n- \*Poin dua:\* Penjelasan dua\. \(05:01\)\n/);
  assert.match(formatted, /\n\n\*Ayat Utama:\*\nFilipi 4:6/);
  assert.match(formatted, /\n\n\*Penerapan Praktis:\*\n- Berdoa sebelum bertindak\./);

  const customMultiline = "*Judul Custom*\n\n- Poin manual";
  assert.equal(ensureFormattedWhatsAppText({ ...baseSummary, whatsappText: customMultiline }), customMultiline);
});
