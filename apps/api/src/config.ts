import { config as loadEnvironment } from "dotenv";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const defaultDataDirectory = fileURLToPath(new URL("../../../data/", import.meta.url));
const rootEnvironmentFile = fileURLToPath(new URL("../../../.env", import.meta.url));
loadEnvironment({ path: rootEnvironmentFile, quiet: true });

function parsePositiveInt(value: string | undefined, fallback: number, minimum = 1): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(minimum, Math.floor(parsed)) : fallback;
}

const geminiModel = process.env.GEMINI_MODEL?.trim() || "gemini-helium";
const defaultFallbackModels = ["gemini-3.5-flash-lite", "gemini-4-hydrogen"];
const configuredFallbacks = process.env.GEMINI_FALLBACK_MODELS !== undefined
  ? process.env.GEMINI_FALLBACK_MODELS.split(",").map((item) => item.trim()).filter(Boolean)
  : defaultFallbackModels;

const isProduction = process.env.NODE_ENV === "production";
const adminPassword = process.env.ADMIN_PASSWORD ?? "";
const configuredSessionSecret = process.env.SESSION_SECRET?.trim() ?? "";

if ((adminPassword || isProduction) && configuredSessionSecret.length < 32) {
  throw new Error("SESSION_SECRET minimal 32 karakter ketika ADMIN_PASSWORD atau mode production digunakan.");
}

export const config = {
  port: Number(process.env.PORT ?? 3100),
  webOrigin: process.env.WEB_ORIGIN ?? "http://localhost:5173",
  trustProxy: process.env.TRUST_PROXY !== undefined ? process.env.TRUST_PROXY === "true" : isProduction,
  maxUploadMb: parsePositiveInt(process.env.MAX_UPLOAD_MB, 100),
  dataDirectory: process.env.DATA_DIR?.trim() || defaultDataDirectory,
  geminiApiKey: process.env.GEMINI_API_KEY?.trim() ?? "",
  geminiModel,
  geminiFallbackModels: Array.from(new Set(configuredFallbacks)).filter((model) => model !== geminiModel),
  aiProvider: process.env.AI_PROVIDER === "mock" ? "mock" as const : "gemini" as const,
  retainOriginalAudio: process.env.RETAIN_ORIGINAL_AUDIO === "true",
  adminPassword,
  sessionSecret: configuredSessionSecret || randomBytes(32).toString("hex"),
  isProduction,
  maxConcurrentJobs: parsePositiveInt(process.env.MAX_CONCURRENT_JOBS, 1),
  maxActiveJobsPerUser: parsePositiveInt(process.env.MAX_ACTIVE_JOBS_PER_USER, 2),
  maxQueuedJobs: parsePositiveInt(process.env.MAX_QUEUED_JOBS, 20),
  maxUploadsPerHour: parsePositiveInt(process.env.MAX_UPLOADS_PER_HOUR, 6),
  jobTtlHours: parsePositiveInt(process.env.JOB_TTL_HOURS, 24, 0),
  minGeminiIntervalMs: parsePositiveInt(process.env.MIN_GEMINI_INTERVAL_MS, 4000, 0),
  webstringUrl: process.env.WEBSTRING_URL?.trim() ?? "",
  webstringAgentKey: process.env.WEBSTRING_AGENT_KEY?.trim() ?? "",
  webstringNodeId: process.env.WEBSTRING_NODE_ID?.trim() || undefined,
  webstringNodeName: process.env.WEBSTRING_NODE_NAME?.trim() || undefined,
  webstringHeartbeatIntervalMs: process.env.WEBSTRING_HEARTBEAT_INTERVAL_MS
    ? parsePositiveInt(process.env.WEBSTRING_HEARTBEAT_INTERVAL_MS, 20_000, 5_000)
    : undefined,
};
