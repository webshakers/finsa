import { spawn } from "node:child_process";

process.env.FIRMAN_MANAGED_DEV = "true";

// Fastify di-import ke proses ini sendiri. Jika runner berhenti, socket API
// otomatis ditutup oleh OS sehingga tidak ada watcher anak yang menjadi orphan.
const { app } = await import("../apps/api/dist/server.js");

const web = spawn("npm", ["run", "dev", "-w", "@firman/web"], {
  stdio: "inherit",
  // Tetap di process group terminal yang sama agar Ctrl+C langsung mencapai
  // npm, Vite, esbuild, dan API. API sendiri hidup di proses runner ini.
  detached: false,
});

let shuttingDown = false;

function signalWeb(signal) {
  if (!web.pid || web.exitCode !== null) return;
  try {
    web.kill(signal);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
  }
}

async function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  signalWeb("SIGTERM");
  await app.close().catch(() => undefined);
  process.exitCode = exitCode;
}

process.once("SIGINT", () => void shutdown(130));
process.once("SIGTERM", () => void shutdown(0));

web.once("error", (error) => {
  console.error("Gagal menjalankan Vite:", error.message);
  void shutdown(1);
});
web.once("exit", (code, signal) => {
  if (!shuttingDown) {
    console.error(`Vite berhenti (${signal ?? `exit ${code ?? 1}`}).`);
    void shutdown(code ?? 1);
  }
});
