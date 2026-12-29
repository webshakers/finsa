import { z } from "zod";

export const processingStatusSchema = z.enum([
  "uploaded",
  "preparing_audio",
  "transcribing",
  "classifying",
  "summarizing",
  "ready_for_review",
  "failed",
]);

export type ProcessingStatus = z.infer<typeof processingStatusSchema>;

export const createJobFieldsSchema = z.object({
  title: z.string().trim().min(1).max(160),
  serviceDate: z.iso.date(),
  speakerHint: z.string().trim().max(120).nullable(),
});

export const sermonJobSchema = z.object({
  id: z.string(),
  ownerId: z.string().nullable().optional().default(null),
  title: z.string(),
  serviceDate: z.string(),
  speakerHint: z.string().nullable(),
  originalFileName: z.string(),
  status: processingStatusSchema,
  progress: z.number().min(0).max(100),
  createdAt: z.string(),
  updatedAt: z.string(),
  reviewStatus: z.enum(["pending", "approved"]).default("pending"),
  approvedAt: z.string().nullable().default(null),
  sharedAt: z.string().nullable().default(null),
  analysisProvider: z.enum(["mock", "gemini"]).default("gemini"),
  error: z.string().nullable(),
});

export type SermonJob = z.infer<typeof sermonJobSchema>;

export const segmentTypeSchema = z.enum([
  "sermon",
  "scripture_reading",
  "prayer",
  "announcement",
  "music",
  "audience",
  "noise",
  "uncertain",
]);

export const transcriptSegmentSchema = z.object({
  startSeconds: z.number().nonnegative(),
  endSeconds: z.number().nonnegative(),
  speaker: z.string(),
  text: z.string(),
  type: segmentTypeSchema,
  relevantToSermon: z.boolean(),
  confidence: z.number().min(0).max(1),
});

export const sermonSummarySchema = z.object({
  title: z.string().min(1),
  mainTheme: z.string().min(1),
  keyPoints: z.array(z.object({
    point: z.string().min(1),
    explanation: z.string().min(1),
    sourceTimestamps: z.array(z.string()),
  })),
  scriptureReferences: z.array(z.object({
    reference: z.string().min(1),
    explicitlyMentioned: z.boolean(),
  })),
  practicalApplications: z.array(z.string()),
  closingMessage: z.string(),
  whatsappText: z.string().min(1),
  uncertainClaims: z.array(z.string()),
});

export const sermonResultSchema = z.object({
  language: z.string(),
  speakers: z.array(z.object({ id: z.string(), label: z.string().nullable() })),
  segments: z.array(transcriptSegmentSchema),
  summary: sermonSummarySchema,
});

export type SermonResult = z.infer<typeof sermonResultSchema>;
export type SermonSummary = z.infer<typeof sermonSummarySchema>;

export const sermonJobDetailSchema = z.object({
  job: sermonJobSchema,
  result: sermonResultSchema.nullable(),
});

export type SermonJobDetail = z.infer<typeof sermonJobDetailSchema>;

export const serviceLimitsSchema = z.object({
  maxUploadMb: z.number(),
  maxActiveJobsPerUser: z.number(),
  maxQueuedJobs: z.number(),
  maxUploadsPerHour: z.number(),
  jobTtlHours: z.number(),
  activeOrQueuedJobs: z.number(),
});

export type ServiceLimits = z.infer<typeof serviceLimitsSchema>;

export const createJobResponseSchema = z.object({ job: sermonJobSchema });
export const jobListResponseSchema = z.object({
  jobs: z.array(sermonJobSchema),
  limits: serviceLimitsSchema.optional(),
});

function cleanInlineText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Build a clean, WhatsApp-friendly multi-line summary with native bullets and spacing. */
export function formatWhatsAppSummary(summary: SermonSummary): string {
  const sections: string[] = [];

  const title = cleanInlineText(summary.title);
  sections.push(`*Ringkasan Khotbah: ${title}*`);

  const mainTheme = cleanInlineText(summary.mainTheme);
  if (mainTheme) {
    sections.push(`*Tema Utama:*\n${mainTheme}`);
  }

  if (summary.keyPoints.length > 0) {
    const bullets = summary.keyPoints.map((item) => {
      const point = cleanInlineText(item.point);
      const explanation = cleanInlineText(item.explanation);
      const timestamps = item.sourceTimestamps.map((ts) => cleanInlineText(ts)).filter(Boolean);
      const suffix = timestamps.length > 0 ? ` (${timestamps.join(", ")})` : "";
      return `- *${point}:* ${explanation}${suffix}`;
    });
    sections.push(`*Poin-poin Penting:*\n${bullets.join("\n")}`);
  }

  if (summary.scriptureReferences.length > 0) {
    const refs = summary.scriptureReferences
      .map((item) => cleanInlineText(item.reference))
      .filter(Boolean);
    if (refs.length > 0) {
      sections.push(`*Ayat Utama:*\n${refs.join(", ")}`);
    }
  }

  const applications = summary.practicalApplications
    .map((item) => cleanInlineText(item))
    .filter(Boolean);
  if (applications.length > 0) {
    const bullets = applications.map((item) => `- ${item}`);
    sections.push(`*Penerapan Praktis:*\n${bullets.join("\n")}`);
  }

  const closing = cleanInlineText(summary.closingMessage);
  if (closing) {
    sections.push(`*Penutup:*\n${closing}`);
  }

  return sections.join("\n\n");
}

/** Ensure whatsappText contains real line breaks and valid WhatsApp bullet lines. */
export function ensureFormattedWhatsAppText(summary: SermonSummary): string {
  const normalized = summary.whatsappText
    .replace(/\r\n/g, "\n")
    .replace(/\\n/g, "\n")
    .trim();

  if (!normalized.includes("\n") || /[^\n]\s+-\s+\*/.test(normalized)) {
    return formatWhatsAppSummary(summary);
  }

  return normalized;
}
