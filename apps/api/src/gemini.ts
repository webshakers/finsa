import { GoogleGenAI, createPartFromUri, createUserContent, FileState } from "@google/genai";
import { z } from "zod";
import { sermonResultSchema, type SermonResult } from "@firman/contracts";
import { config } from "./config.js";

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
8. whatsappText harus ringkas, enak dibaca di WhatsApp, dan tidak memakai markdown selain *tebal* serta bullet '-'.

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

export async function analyzeSermon(audioPath: string, speakerHint: string | null): Promise<SermonResult> {
  if (config.aiProvider === "mock") return createMockResult(speakerHint);
  if (!config.geminiApiKey) throw new Error("GEMINI_API_KEY belum dikonfigurasi.");
  const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
  const uploaded = await ai.files.upload({ file: audioPath, config: { mimeType: "audio/flac" } });
  if (!uploaded.name) throw new Error("Gemini tidak mengembalikan nama file.");

  try {
    const activeFile = await waitUntilActive(ai, uploaded.name);
    if (!activeFile.uri || !activeFile.mimeType) throw new Error("URI audio Gemini tidak tersedia.");
    const response = await ai.models.generateContent({
      model: config.geminiModel,
      contents: createUserContent([
        createPartFromUri(activeFile.uri, activeFile.mimeType),
        `${PROMPT}\nPetunjuk nama pembicara dari pengguna: ${speakerHint || "tidak tersedia"}. Petunjuk ini bukan bukti dan jangan dipakai bila audio bertentangan.`,
      ]),
      config: {
        temperature: 0.1,
        responseMimeType: "application/json",
        responseJsonSchema: z.toJSONSchema(sermonResultSchema),
      },
    });
    if (!response.text) throw new Error("Gemini mengembalikan respons kosong.");
    return sermonResultSchema.parse(JSON.parse(response.text));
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
      whatsappText: "*Hasil Simulasi Khotbah*\n\n- Pipeline pemrosesan audio berhasil diverifikasi.",
      uncertainClaims: [],
    },
  });
}
