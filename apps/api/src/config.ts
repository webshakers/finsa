import { config as loadEnvironment } from "dotenv";
import { fileURLToPath } from "node:url";

const defaultDataDirectory = fileURLToPath(new URL("../../../data/", import.meta.url));
const rootEnvironmentFile = fileURLToPath(new URL("../../../.env", import.meta.url));
loadEnvironment({ path: rootEnvironmentFile, quiet: true });

export const config = {
  port: Number(process.env.PORT ?? 3100),
  webOrigin: process.env.WEB_ORIGIN ?? "http://localhost:5173",
  maxUploadMb: Number(process.env.MAX_UPLOAD_MB ?? 250),
  dataDirectory: process.env.DATA_DIR?.trim() || defaultDataDirectory,
  geminiApiKey: process.env.GEMINI_API_KEY?.trim() ?? "",
  geminiModel: process.env.GEMINI_MODEL?.trim() || "gemini-2.5-flash",
  aiProvider: process.env.AI_PROVIDER === "mock" ? "mock" as const : "gemini" as const,
  retainOriginalAudio: process.env.RETAIN_ORIGINAL_AUDIO === "true",
  whatsappAccessToken: process.env.WHATSAPP_ACCESS_TOKEN?.trim() ?? "",
  whatsappPhoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID?.trim() ?? "",
  whatsappGraphVersion: process.env.WHATSAPP_GRAPH_VERSION?.trim() || "v23.0",
  adminPassword: process.env.ADMIN_PASSWORD ?? "",
  sessionSecret: process.env.SESSION_SECRET ?? "",
  isProduction: process.env.NODE_ENV === "production",
  maxConcurrentJobs: Number.isFinite(Number(process.env.MAX_CONCURRENT_JOBS))
    ? Math.max(1, Math.floor(Number(process.env.MAX_CONCURRENT_JOBS)))
    : 1,
};

if (config.adminPassword && config.sessionSecret.length < 32) {
  throw new Error("SESSION_SECRET minimal 32 karakter ketika ADMIN_PASSWORD digunakan.");
}
