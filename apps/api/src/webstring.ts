import { readFileSync } from "node:fs";
import {
  createWebstringAgent,
  type AgentEventInput,
  type AgentLogger,
  type AppHealthStatus,
  type AppSnapshot,
  type WebstringAgent,
} from "webstring-agent-sdk";
import { config } from "./config.js";

export interface QueueStatsSnapshot {
  runningCount: number;
  queuedCount: number;
  totalPending: number;
}

interface TelemetryState {
  completedJobs: number;
  failedJobs: number;
  consecutiveFailures: number;
  degraded: boolean;
  lastCompletedAt: string | null;
  lastError: string;
}

function readPackageVersion(): string {
  try {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : "0.1.0";
  } catch {
    return "0.1.0";
  }
}

const APP_VERSION = readPackageVersion();

export interface FinsaWebstringController {
  agent: WebstringAgent;
  setQueueStatsProvider: (provider: () => QueueStatsSnapshot) => void;
  setLogger: (nextLogger: AgentLogger) => void;
  recordJobSucceeded: () => void;
  recordJobFailed: (jobId: string, userMessage: string, error: unknown) => void;
  reportEvent: (event: AgentEventInput) => void;
  getTelemetryState: () => Readonly<TelemetryState>;
}

export interface CreateFinsaWebstringOptions {
  url?: string;
  agentKey?: string;
  nodeId?: string;
  nodeName?: string;
  intervalMs?: number;
  initialDelayMs?: number;
  getQueueStats?: () => QueueStatsSnapshot;
  logger?: AgentLogger;
}

function isCriticalSystemError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  return error.code === "ENOENT" || error.code === "ENOSPC";
}

function buildHealthSnapshot(
  state: TelemetryState,
  queueStats: QueueStatsSnapshot,
): Partial<AppSnapshot> {
  let healthStatus: AppHealthStatus = "online";
  let lastError = state.lastError;

  if (config.aiProvider === "gemini" && !config.geminiApiKey) {
    healthStatus = "degraded";
    lastError = "GEMINI_API_KEY belum dikonfigurasi.";
  } else if (state.degraded || state.consecutiveFailures >= 3) {
    healthStatus = "degraded";
  }

  return {
    healthStatus,
    lastError,
    metrics: {
      aiProvider: config.aiProvider,
      geminiModel: config.geminiModel,
      authMode: config.adminPassword ? "admin" : "public",
      runningJobs: queueStats.runningCount,
      queuedJobs: queueStats.queuedCount,
      totalPendingJobs: queueStats.totalPending,
      maxConcurrentJobs: config.maxConcurrentJobs,
      maxQueuedJobs: config.maxQueuedJobs,
      completedJobs: state.completedJobs,
      failedJobs: state.failedJobs,
      consecutiveFailures: state.consecutiveFailures,
      ...(state.lastCompletedAt ? { lastCompletedAt: state.lastCompletedAt } : {}),
    },
  };
}

/** Create a Webstring agent controller wired to Finsa worker telemetry and health checks. */
export function createFinsaWebstringController(
  options: CreateFinsaWebstringOptions = {},
): FinsaWebstringController {
  let queueStatsProvider: () => QueueStatsSnapshot = options.getQueueStats ?? (() => ({
    runningCount: 0,
    queuedCount: 0,
    totalPending: 0,
  }));

  let activeLogger: AgentLogger = options.logger ?? {
    log: (message) => console.log(message),
    warn: (message) => console.warn(message),
  };

  const state: TelemetryState = {
    completedJobs: 0,
    failedJobs: 0,
    consecutiveFailures: 0,
    degraded: false,
    lastCompletedAt: null,
    lastError: "",
  };

  const initialStatus: AppHealthStatus =
    config.aiProvider === "gemini" && !config.geminiApiKey ? "degraded" : "online";

  const url = options.url ?? (config.webstringUrl || undefined);
  const agentKey = options.agentKey ?? (config.webstringAgentKey || undefined);
  const nodeId = options.nodeId ?? config.webstringNodeId;
  const nodeName = options.nodeName ?? config.webstringNodeName;
  const intervalMs = options.intervalMs ?? config.webstringHeartbeatIntervalMs;

  const agent = createWebstringAgent({
    ...(url !== undefined ? { url } : {}),
    ...(agentKey !== undefined ? { agentKey } : {}),
    ...(nodeId !== undefined ? { nodeId } : {}),
    ...(nodeName !== undefined ? { nodeName } : {}),
    ...(intervalMs !== undefined ? { intervalMs } : {}),
    ...(options.initialDelayMs !== undefined ? { initialDelayMs: options.initialDelayMs } : {}),
    appName: "finsa",
    appVersion: APP_VERSION,
    initialHealthStatus: initialStatus,
    getAppStatus: () => buildHealthSnapshot(state, queueStatsProvider()),
    logger: {
      log: (message) => activeLogger.log(message),
      warn: (message) => activeLogger.warn(message),
    },
  });

  function reportEvent(event: AgentEventInput) {
    if (!agent.isEnabled()) return;
    void agent.reportEvent(event).catch(() => undefined);
  }

  function recordJobSucceeded() {
    state.completedJobs += 1;
    state.consecutiveFailures = 0;
    state.degraded = false;
    state.lastCompletedAt = new Date().toISOString();
    state.lastError = "";
    const status: AppHealthStatus =
      config.aiProvider === "gemini" && !config.geminiApiKey ? "degraded" : "online";
    agent.setHealthStatus(
      status,
      status === "degraded" ? "GEMINI_API_KEY belum dikonfigurasi." : "",
    );
  }

  function recordJobFailed(jobId: string, userMessage: string, error: unknown) {
    state.failedJobs += 1;
    state.consecutiveFailures += 1;
    state.lastError = userMessage;

    const critical = isCriticalSystemError(error);
    if (critical || state.consecutiveFailures >= 3) {
      state.degraded = true;
      agent.setHealthStatus("degraded", userMessage);
    }

    const errorCode =
      error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code
        : undefined;

    reportEvent({
      type: "JOB_PROCESSING_FAILED",
      severity: critical ? "critical" : "high",
      title: "Pemrosesan Audio Khotbah Gagal",
      description: userMessage,
      details: {
        jobId,
        aiProvider: config.aiProvider,
        consecutiveFailures: state.consecutiveFailures,
        ...(errorCode ? { errorCode } : {}),
      },
    });
  }

  return {
    agent,
    setQueueStatsProvider: (provider) => {
      queueStatsProvider = provider;
    },
    setLogger: (nextLogger) => {
      activeLogger = nextLogger;
    },
    recordJobSucceeded,
    recordJobFailed,
    reportEvent,
    getTelemetryState: () => ({ ...state }),
  };
}

export const webstringController = createFinsaWebstringController();
export const webstringAgent = webstringController.agent;
