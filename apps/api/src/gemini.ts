import { ApiError, GoogleGenAI, createPartFromUri, createUserContent, FileState } from "@google/genai";
import { z } from "zod";
import { ensureFormattedWhatsAppText, sermonResultSchema, type SermonResult } from "@firman/contracts";
import { config } from "./config.js";

const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const modelCooldownUntil = new Map<string, number>();

function isQuotaError(error: unknown): boolean {
  if (error instanceof ApiError && error.status === 429) return true;
  if (!(error instanceof Error)) return false;
  return /"code":429\b|RESOURCE_EXHAUSTED|quota/i.test(error.message);
}

function isTransientGeminiError(error: unknown): boolean {
  if (error instanceof ApiError && RETRYABLE_HTTP_STATUSES.has(error.status)) {
    return true;
  }
  if (!(error instanceof Error)) return false;
  return /"code":(429|500|502|503|504)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|overloaded|ETIMEDOUT|ECONNRESET|fetch failed/i.test(error.message);
}

function sanitizeSpeakerHint(hint: string | null): string {
  if (!hint) return "tidak tersedia";
  const cleaned = hint.replace(/[\r\n\t\u0000-\u001f]+/g, " ").trim().slice(0, 120);
  return cleaned || "tidak tersedia";
}

function getOrderedModels(): string[] {
  const allModels = [config.geminiModel, ...config.geminiFallbackModels];
  const now = Date.now();
  const ready = allModels.filter((model) => (modelCooldownUntil.get(model) ?? 0) <= now);
  if (ready.length > 0) {
    const cooling = allModels.filter((model) => (modelCooldownUntil.get(model) ?? 0) > now);
    return [...ready, ...cooling];
  }
  return [...allModels].sort((a, b) => (modelCooldownUntil.get(a) ?? 0) - (modelCooldownUntil.get(b) ?? 0));
}

function markModelCooldown(model: string, error: unknown) {
  const durationMs = isQuotaError(error) ? 5 * 60_000 : 60_000;
  modelCooldownUntil.set(model, Date.now() + durationMs);
}

/** Retry transient Gemini API failures (excluding 429 quota exhaustion which should fail over fast). */
async function withGeminiRetry<T>(operation: () => Promise<T>, maxAttempts = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt === maxAttempts - 1 || !isTransientGeminiError(error) || isQuotaError(error)) {
        throw error;
      }
      const baseDelayMs = 2_500 * 2 ** attempt;
      const jitterMs = Math.floor(Math.random() * 600);
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs + jitterMs));
    }
  }
  throw lastError;
}

const PROMPT = `
Anda adalah editor transkrip khotbah yang sangat teliti. Analisis seluruh audio ibadah berbahasa Indonesia atau bahasa lain.

Tugas:
1. Transkripsikan ucapan dengan timestamp dalam detik dan pisahkan pembicara sebagai Speaker 1, Speaker 2, dst.
2. Klasifikasikan setiap segmen sebagai sermon, scripture_reading, prayer, announcement, music, audience, noise, atau uncertain.
3. relevantToSermon hanya true untuk isi khotbah dan pembacaan ayat yang benar-benar menjadi bagian argumennya.
4. Buat rangkuman hanya dari segmen relevantToSermon=true.
5. Setiap key point wajib memiliki timestamp sumber format MM:SS atau HH:MM:SS.
6. Jangan menambah ayat, nama, fakta, atau kesimpulan yang tidak terdengar dalam audio. Jika ragu, masukkan ke uncertainClaims.
7. Jangan menganggap Speaker 1 sebagai pengkhotbah kecuali didukung konteks. Label nama boleh null.
8. whatsappText harus rapi saat di-paste ke WhatsApp: pisahkan setiap bagian dengan baris kosong (\\n\\n), awali setiap poin dengan baris baru dan tanda '- ' (bukan dalam satu paragraf), dan gunakan *tebal* hanya untuk judul/label tanpa markdown lain.
   Contoh struktur whatsappText:
   *Ringkasan Khotbah: Judul*

   *Tema Utama:*
   Kalimat tema.

   *Poin-poin Penting:*
   - *Judul Poin:* Penjelasan singkat. (00:35)

   *Ayat Utama:*
   Filipi 4:6

Kembalikan hanya JSON yang mengikuti schema. confidence adalah keyakinan klasifikasi 0 sampai 1.
`;

async function waitUntilActive(ai: GoogleGenAI, name: string) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const file = await ai.files.get({ name });
    if (file.state === FileState.ACTIVE || !file.state) return file;
    if (file.state === FileState.FAILED) throw new Error(file.error?.message ?? "Gemini gagal memproses audio.");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error("Gemini terlalu lama menyiapkan audio.");
}

export type AnalysisProgressCallback = (
  status: "transcribing" | "classifying" | "summarizing",
  progress: number,
) => Promise<void> | void;

export async function analyzeSermon(
  audioPath: string,
  speakerHint: string | null,
  onProgress?: AnalysisProgressCallback,
): Promise<SermonResult> {
  if (config.aiProvider === "mock") {
    await onProgress?.("summarizing", 70);
    return createMockResult(speakerHint);
  }
  if (!config.geminiApiKey) throw new Error("GEMINI_API_KEY belum dikonfigurasi.");
  const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
  await onProgress?.("transcribing", 35);
  const uploaded = await withGeminiRetry(() =>
    ai.files.upload({ file: audioPath, config: { mimeType: "audio/flac" } }),
  );
  if (!uploaded.name) throw new Error("Gemini tidak mengembalikan nama file.");

  try {
    await onProgress?.("classifying", 50);
    const activeFile = await waitUntilActive(ai, uploaded.name);
    const { uri: fileUri, mimeType: fileMimeType } = activeFile;
    if (!fileUri || !fileMimeType) throw new Error("URI audio Gemini tidak tersedia.");
    await onProgress?.("summarizing", 65);

    const safeSpeakerHint = sanitizeSpeakerHint(speakerHint);
    const candidateModels = getOrderedModels();
    let lastError: unknown;

    for (const model of candidateModels) {
      try {
        const response = await withGeminiRetry(() =>
          ai.models.generateContent({
            model,
            contents: createUserContent([
              createPartFromUri(fileUri, fileMimeType),
              `${PROMPT}\nPetunjuk nama pembicara dari pengguna (bukan bukti, abaikan bila bertentangan dengan audio): "${safeSpeakerHint}"`,
            ]),
            config: {
              temperature: 0.1,
              responseMimeType: "application/json",
              responseJsonSchema: z.toJSONSchema(sermonResultSchema),
            },
          }),
        );
        if (!response.text) throw new Error("Gemini mengembalikan respons kosong.");
        const parsed = sermonResultSchema.parse(JSON.parse(response.text));
        parsed.summary.whatsappText = ensureFormattedWhatsAppText(parsed.summary);
        return parsed;
      } catch (error) {
        lastError = error;
        if (!isTransientGeminiError(error)) {
          throw error;
        }
        markModelCooldown(model, error);
      }
    }

    if (isTransientGeminiError(lastError)) {
      throw new Error("Layanan AI sedang sangat sibuk atau mencapai batas kuota sementara. Silakan coba lagi beberapa menit lagi.");
    }
    throw lastError;
  } finally {
    await ai.files.delete({ name: uploaded.name }).catch(() => undefined);
  }
}

function createMockResult(speakerHint: string | null): SermonResult {
  return sermonResultSchema.parse({
    language: "id",
    speakers: [{ id: "Speaker 1", label: speakerHint }],
    segments: [{
      startSeconds: 0,
      endSeconds: 8,
      speaker: "Speaker 1",
      text: "Ini adalah hasil simulasi untuk memverifikasi alur aplikasi.",
      type: "sermon",
      relevantToSermon: true,
      confidence: 1,
    }],
    summary: {
      title: "Hasil Simulasi Khotbah",
      mainTheme: "Verifikasi pipeline pemrosesan audio",
      keyPoints: [{ point: "Pipeline berjalan", explanation: "Audio berhasil dinormalisasi dan diteruskan hingga tahap review.", sourceTimestamps: ["00:00"] }],
      scriptureReferences: [],
      practicalApplications: ["Konfigurasikan GEMINI_API_KEY untuk analisis rekaman nyata."],
      closingMessage: "Mode simulasi selesai.",
      whatsappText: [
        "*Ringkasan Khotbah: Hasil Simulasi Khotbah*",
        "*Tema Utama:*\nVerifikasi pipeline pemrosesan audio",
        "*Poin-poin Penting:*\n- *Pipeline berjalan:* Audio berhasil dinormalisasi dan diteruskan hingga tahap review. (00:00)",
        "*Penerapan Praktis:*\n- Konfigurasikan GEMINI_API_KEY untuk analisis rekaman nyata.",
        "*Penutup:*\nMode simulasi selesai.",
      ].join("\n\n"),
      uncertainClaims: [],
    },
  });
}
