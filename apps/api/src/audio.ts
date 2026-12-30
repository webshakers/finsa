import { existsSync } from "node:fs";
import { access, open, unlink } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { execa } from "execa";
import ffmpegStatic from "ffmpeg-static";

/** Resolve FFmpeg from FFMPEG_PATH, PATH, or the bundled ffmpeg-static binary. */
export function resolveFfmpegExecutable(): string {
  const configured = process.env.FFMPEG_PATH?.trim();
  if (configured) return configured;

  const binaryName = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  const pathEntries = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const directory of pathEntries) {
    const candidate = join(directory, binaryName);
    if (existsSync(candidate)) return candidate;
  }

  if (typeof ffmpegStatic === "string" && existsSync(ffmpegStatic)) {
    return ffmpegStatic;
  }
  return "ffmpeg";
}

/** Verify leading magic bytes match a supported audio/media container. */
export async function validateAudioHeader(filePath: string): Promise<boolean> {
  const handle = await open(filePath, "r");
  try {
    const header = Buffer.alloc(16);
    const { bytesRead } = await handle.read(header, 0, 16, 0);
    if (bytesRead < 4) return false;

    const head4 = header.subarray(0, 4).toString("ascii");
    if (head4 === "RIFF" || head4 === "fLaC" || head4 === "OggS" || head4 === "FORM" || head4 === "caff") {
      return true;
    }
    if (header.subarray(0, 3).toString("ascii") === "ID3") return true;
    if (bytesRead >= 5 && header.subarray(0, 5).toString("ascii") === "#!AMR") return true;
    if (bytesRead >= 8 && header.subarray(4, 8).toString("ascii") === "ftyp") return true;
    // EBML header for WebM / Matroska recordings.
    if (header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) return true;
    // Raw MPEG (MP3) or ADTS (AAC) audio frame sync.
    const b0 = header[0] ?? 0;
    const b1 = header[1] ?? 0;
    if (b0 === 0xff && (b1 & 0xe0) === 0xe0) return true;

    return false;
  } finally {
    await handle.close();
  }
}

export async function normalizeAudio(inputPath: string, outputPath: string) {
  await execa(resolveFfmpegExecutable(), [
    "-hide_banner", "-loglevel", "error", "-y",
    "-i", inputPath,
    "-vn",
    // Downsample ke mono 16 kHz lebih dulu agar filter suara ringan di VPS dan terhindar dari oversampling 192 kHz loudnorm.
    "-af", "aresample=16000,aformat=channel_layouts=mono,highpass=f=80,afftdn=nf=-25,dynaudnorm=f=150:g=15",
    "-ac", "1", "-ar", "16000",
    "-c:a", "flac", outputPath,
  ], {
    timeout: 600_000,
    maxBuffer: 1024 * 1024,
  });
  await access(outputPath);
}

export async function removeIfPresent(path: string) {
  await unlink(path).catch((error: unknown) => {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  });
}
