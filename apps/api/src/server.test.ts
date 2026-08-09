import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDirectory = await mkdtemp(join(tmpdir(), "firman-api-"));
process.env.DATA_DIR = testDirectory;
process.env.AI_PROVIDER = "mock";
process.env.FIRMAN_NO_LISTEN = "true";
process.env.ADMIN_PASSWORD = "password-benar";
process.env.SESSION_SECRET = "01234567890123456789012345678901";

const { app } = await import("./server.js");

after(async () => {
  await app.close();
  await rm(testDirectory, { recursive: true, force: true });
});

test("API melindungi job dengan sesi signed cookie", async () => {
  const anonymous = await app.inject({ method: "GET", url: "/api/jobs" });
  assert.equal(anonymous.statusCode, 401);

  const wrong = await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "salah" } });
  assert.equal(wrong.statusCode, 401);

  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "password-benar" } });
  assert.equal(login.statusCode, 200);
  const cookie = login.headers["set-cookie"];
  assert.equal(typeof cookie, "string");

  const authenticated = await app.inject({ method: "GET", url: "/api/jobs", headers: { cookie: cookie as string } });
  assert.equal(authenticated.statusCode, 200);
  assert.deepEqual(authenticated.json(), { jobs: [] });
});

test("API menolak ID malformed sebelum akses penyimpanan", async () => {
  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "password-benar" } });
  const response = await app.inject({
    method: "GET",
    url: "/api/jobs/..%2F..%2Fetc%2Fpasswd",
    headers: { cookie: login.headers["set-cookie"] as string },
  });
  assert.equal(response.statusCode, 400);
});
