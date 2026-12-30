import assert from "node:assert/strict";
import { describe, it } from "node:test";

process.env.AI_PROVIDER = "mock";
process.env.WEBSTRING_URL = "";
process.env.WEBSTRING_AGENT_KEY = "";

const { createFinsaWebstringController } = await import("./webstring.js");

interface RecordedRequest {
  url: string;
  method: string;
  agentKey: string | null;
  body: Record<string, unknown>;
}

function withMockFetch<T>(
  fn: (received: RecordedRequest[]) => Promise<T>,
): Promise<T> {
  const received: RecordedRequest[] = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const rawBody = typeof init?.body === "string" ? init.body : "{}";

    received.push({
      url,
      method: init?.method ?? "GET",
      agentKey: headers.get("x-agent-key"),
      body: JSON.parse(rawBody) as Record<string, unknown>,
    });

    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof globalThis.fetch;

  return fn(received).finally(() => {
    globalThis.fetch = originalFetch;
  });
}

describe("Webstring agent integration", () => {
  it("menonaktifkan agen secara aman saat WEBSTRING_URL atau WEBSTRING_AGENT_KEY kosong", async () => {
    const controller = createFinsaWebstringController({
      url: "",
      agentKey: "",
      logger: { log: () => {}, warn: () => {} },
    });

    assert.equal(controller.agent.isEnabled(), false);
    const result = await controller.agent.sendHeartbeat();
    assert.equal(result.skipped, true);
  });

  it("mengirim heartbeat dengan metrik antrean, event gagal, status degraded, dan pemulihan", async () => {
    await withMockFetch(async (received) => {
      let runningCount = 1;
      let queuedCount = 2;
      const controller = createFinsaWebstringController({
        url: "https://webstring.example.test",
        agentKey: "finsa-secret-key",
        nodeId: "finsa-test-node",
        nodeName: "Finsa Test Node",
        getQueueStats: () => ({
          runningCount,
          queuedCount,
          totalPending: runningCount + queuedCount,
        }),
        logger: { log: () => {}, warn: () => {} },
      });

      assert.equal(controller.agent.isEnabled(), true);

      const hb = await controller.agent.sendHeartbeat();
      assert.equal(hb.ok, true, `Expected heartbeat to succeed, got: ${JSON.stringify(hb)}`);
      assert.equal(received.length, 1);

      const firstPayload = received[0]!;
      assert.equal(firstPayload.url, "https://webstring.example.test/api/agents/heartbeat");
      assert.equal(firstPayload.agentKey, "finsa-secret-key");
      assert.equal(firstPayload.body.nodeId, "finsa-test-node");
      assert.equal(firstPayload.body.status, "online");

      const firstApp = firstPayload.body.app as Record<string, unknown>;
      assert.equal(firstApp.name, "finsa");
      assert.equal(firstApp.healthStatus, "online");

      const metrics = firstApp.metrics as Record<string, unknown>;
      assert.equal(metrics.runningJobs, 1);
      assert.equal(metrics.queuedJobs, 2);
      assert.equal(metrics.totalPendingJobs, 3);
      assert.equal(metrics.completedJobs, 0);
      assert.equal(metrics.failedJobs, 0);

      // Kegagalan sistem kritis langsung menandai status degraded dan mengirim event.
      const criticalErr = Object.assign(new Error("spawn ffmpeg ENOENT"), { code: "ENOENT" });
      controller.recordJobFailed("job-1", "FFmpeg tidak ditemukan di server.", criticalErr);
      await new Promise((resolve) => setTimeout(resolve, 20));

      const eventReq = received.find((item) => item.url.endsWith("/api/agents/event"));
      assert.ok(eventReq, "Harus mengirim event JOB_PROCESSING_FAILED");
      assert.equal(eventReq.body.type, "JOB_PROCESSING_FAILED");
      assert.equal(eventReq.body.severity, "critical");

      const degradedSnapshot = await controller.agent.getSnapshot();
      assert.equal(degradedSnapshot.status, "degraded");
      assert.equal(degradedSnapshot.app.healthStatus, "degraded");
      assert.equal(degradedSnapshot.app.lastError, "FFmpeg tidak ditemukan di server.");
      assert.equal(degradedSnapshot.app.metrics?.failedJobs, 1);

      // Pemulihan saat job berikutnya sukses.
      runningCount = 0;
      queuedCount = 0;
      controller.recordJobSucceeded();
      await new Promise((resolve) => setTimeout(resolve, 20));

      const recoveredSnapshot = await controller.agent.getSnapshot();
      assert.equal(recoveredSnapshot.status, "online");
      assert.equal(recoveredSnapshot.app.healthStatus, "online");
      assert.equal(recoveredSnapshot.app.metrics?.completedJobs, 1);
      assert.equal(recoveredSnapshot.app.metrics?.consecutiveFailures, 0);

      // 3 kegagalan beruntun non-kritis juga menandai status degraded.
      controller.recordJobFailed("job-2", "Error 1", new Error("err1"));
      controller.recordJobFailed("job-3", "Error 2", new Error("err2"));
      assert.equal((await controller.agent.getSnapshot()).app.healthStatus, "online");
      controller.recordJobFailed("job-4", "Error 3", new Error("err3"));
      assert.equal((await controller.agent.getSnapshot()).app.healthStatus, "degraded");

      // Stop mem-flush status stopped.
      const beforeStopCount = received.length;
      await controller.agent.stop({ flush: true, reason: "Unit test shutdown" });
      assert.ok(received.length > beforeStopCount);
      const stopReq = received[received.length - 1]!;
      assert.equal(stopReq.url, "https://webstring.example.test/api/agents/heartbeat");
      assert.equal((stopReq.body.app as Record<string, unknown>).healthStatus, "stopped");
    });
  });
});
