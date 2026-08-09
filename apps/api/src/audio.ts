import { access, unlink } from "node:fs/promises";
import { execa } from "execa";

export async function normalizeAudio(inputPath: string, outputPath: string) {
  await execa("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-i", inputPath,
    "-vn", "-ac", "1", "-ar", "16000",
    "-af", "highpass=f=80,afftdn=nf=-25,loudnorm=I=-16:LRA=11:TP=-1.5",
    "-c:a", "flac", outputPath,
  ]);
  await access(outputPath);
}

export async function removeIfPresent(path: string) {
  await unlink(path).catch((error: unknown) => {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  });
}
