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
const { processJob } = await import("./worker.js");
const { sermonResultSchema } = await import("@firman/contracts");

after(async () => {
  await rm(testDirectory, { recursive: true, force: true });
});

test("pipeline mock mencapai review tetapi mempertahankan audio asli", async () => {
  await store.initializeStore();
  const id = randomUUID();
  const audioPath = join(store.directories.audio, `${id}.wav`);
  await execa("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=0.2", audioPath,
  ]);

  const now = new Date().toISOString();
  const job: SermonJob = {
    id,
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

test("edit membatalkan approval dan delete menghapus seluruh job", async () => {
  const jobs = await store.listJobs();
  const id = jobs[0]?.id;
  assert.ok(id);
  const approved = await store.approveJob(id);
  assert.equal(approved.job.reviewStatus, "approved");

  const summary = approved.result!.summary;
  const edited = await store.updateSummary(id, { ...summary, title: "Judul hasil review" });
  assert.equal(edited.job.reviewStatus, "pending");
  assert.equal(edited.job.approvedAt, null);
  assert.equal(edited.result?.summary.title, "Judul hasil review");

  assert.equal(await store.deleteJob(id), true);
  assert.equal(await store.getJob(id), null);
});
