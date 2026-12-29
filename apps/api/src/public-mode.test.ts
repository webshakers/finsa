import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { execa } from "execa";

const testDirectory = await mkdtemp(join(tmpdir(), "firman-public-"));
process.env.DATA_DIR = testDirectory;
process.env.AI_PROVIDER = "mock";
process.env.FIRMAN_NO_LISTEN = "true";
process.env.ADMIN_PASSWORD = "";
process.env.SESSION_SECRET = "";

const { app } = await import("./server.js");
const { resolveFfmpegExecutable } = await import("./audio.js");

after(async () => {
  await app.close();
  await rm(testDirectory, { recursive: true, force: true });
});

function buildMultipart(fieldName: string, filename: string, contentType: string, payload: Buffer, title = "Khotbah Uji") {
  const boundary = "----FirmanBoundaryTest123";
  const parts = [
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\n${title}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="serviceDate"\r\n\r\n2026-12-29\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`),
    payload,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ];
  return {
    boundary,
    body: Buffer.concat(parts),
  };
}

test("mode publik tanpa login mengisolasi job antar browser dan menolak audio palsu", async () => {
  // Static web serving & proteksi path traversal
  const home = await app.inject({ method: "GET", url: "/" });
  assert.equal(home.statusCode, 200);
  assert.match(home.headers["content-type"] ?? "", /text\/html/);

  const traversal = await app.inject({ method: "GET", url: "/../../package.json" });
  assert.notEqual(traversal.statusCode, 200);

  const limits = await app.inject({ method: "GET", url: "/api/limits" });
  assert.equal(limits.statusCode, 200);
  assert.equal(typeof limits.json().maxUploadMb, "number");

  // Browser A mendapat cookie firman_client otomatis tanpa login
  const firstVisitA = await app.inject({ method: "GET", url: "/api/jobs" });
  assert.equal(firstVisitA.statusCode, 200);
  const cookieA = String(firstVisitA.headers["set-cookie"]).split(";")[0] ?? "";
  assert.ok(cookieA.startsWith("firman_client="));

  // Browser B mendapat cookie firman_client berbeda
  const firstVisitB = await app.inject({ method: "GET", url: "/api/jobs" });
  assert.equal(firstVisitB.statusCode, 200);
  const cookieB = String(firstVisitB.headers["set-cookie"]).split(";")[0] ?? "";
  assert.notEqual(cookieA, cookieB);

  // Tolak file teks yang menyamar sebagai audio/mpeg
  const fakeUpload = buildMultipart("audio", "fake.mp3", "audio/mpeg", Buffer.from("<html>not audio</html>"));
  const rejected = await app.inject({
    method: "POST",
    url: "/api/jobs",
    headers: {
      cookie: cookieA,
      "content-type": `multipart/form-data; boundary=${fakeUpload.boundary}`,
    },
    payload: fakeUpload.body,
  });
  assert.equal(rejected.statusCode, 415);

  // Buat audio WAV valid singkat untuk Browser A
  const wavPath = join(testDirectory, "sample.wav");
  await execa(resolveFfmpegExecutable(), [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=0.2", wavPath,
  ]);
  const { readFile } = await import("node:fs/promises");
  const wavBuffer = await readFile(wavPath);
  const validUpload = buildMultipart("audio", "khotbah.wav", "audio/wav", wavBuffer);

  const created = await app.inject({
    method: "POST",
    url: "/api/jobs",
    headers: {
      cookie: cookieA,
      "content-type": `multipart/form-data; boundary=${validUpload.boundary}`,
    },
    payload: validUpload.body,
  });
  assert.equal(created.statusCode, 201);
  const jobId = created.json().job.id as string;

  // Browser A melihat job-nya, Browser B tidak melihat dan tidak bisa mengakses/menghapus
  const listA = await app.inject({ method: "GET", url: "/api/jobs", headers: { cookie: cookieA } });
  assert.equal(listA.json().jobs.length, 1);

  const listB = await app.inject({ method: "GET", url: "/api/jobs", headers: { cookie: cookieB } });
  assert.equal(listB.json().jobs.length, 0);

  const detailB = await app.inject({ method: "GET", url: `/api/jobs/${jobId}`, headers: { cookie: cookieB } });
  assert.equal(detailB.statusCode, 404);

  const deleteB = await app.inject({ method: "DELETE", url: `/api/jobs/${jobId}`, headers: { cookie: cookieB } });
  assert.equal(deleteB.statusCode, 404);

  // Tunggu worker selesai lalu bersihkan lewat Browser A
  await new Promise((resolve) => setTimeout(resolve, 250));
  const deletedA = await app.inject({ method: "DELETE", url: `/api/jobs/${jobId}`, headers: { cookie: cookieA } });
  assert.equal(deletedA.statusCode, 204);
});
