// In-browser audio extraction with ffmpeg.wasm. The video file is MOUNTED
// (WORKERFS reads the File lazily), never copied into wasm memory, so a
// multi-hour multi-GB file works in a tab. Audio comes out in chunks small
// enough for whisper-1's 25 MB upload cap.

import { FFmpeg } from "@ffmpeg/ffmpeg";
import { fetchFile, toBlobURL } from "@ffmpeg/util";
import coreURL from "@ffmpeg/core?url";
import wasmURL from "@ffmpeg/core/wasm?url";
import fontURL from "./assets/DejaVuSans.ttf?url";
import { parseFfmpegTime } from "./ffmpegLog";

// WHISTLER's proven extraction settings (same as TAOS-LITE /video): 64 kbps
// mono 16 kHz mp3 is plenty for speech recognition. 20-minute chunks come out
// ~9.6 MB — comfortably under whisper's 25 MB cap.
export const CHUNK_SECONDS = 1200;

const MOUNT_DIR = "/mounted";

let ffmpegSingleton: FFmpeg | null = null;

async function getFFmpeg(onLog?: (line: string) => void): Promise<FFmpeg> {
  if (ffmpegSingleton) return ffmpegSingleton;
  const ffmpeg = new FFmpeg();
  if (onLog) {
    ffmpeg.on("log", ({ message }) => onLog(message));
  }
  // Single-threaded core: no SharedArrayBuffer, so no COOP/COEP headers
  // needed — the built site works on any static host. toBlobURL keeps the
  // worker same-origin even if assets end up on a CDN path.
  await ffmpeg.load({
    coreURL: await toBlobURL(coreURL, "text/javascript"),
    wasmURL: await toBlobURL(wasmURL, "application/wasm")
  });
  ffmpegSingleton = ffmpeg;
  return ffmpeg;
}

export interface AudioChunk {
  /** Offset of this chunk's t=0 within the full video, in seconds. */
  startSeconds: number;
  bytes: Uint8Array;
}

/**
 * Read the video's duration without ffmpeg: the <video> element's metadata
 * loader handles MP4/MOV/WebM natively and doesn't touch wasm memory.
 * Resolves 0 ("unknown") rather than hanging or rejecting — Chrome defers
 * media loading in background tabs, and an exotic container can stall the
 * loader; the pipeline handles unknown duration by chunking until the file
 * runs dry.
 */
export function probeDuration(file: File): Promise<number> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    const finish = (value: number) => {
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      resolve(value);
    };
    const timer = setTimeout(() => finish(0), 8000);
    video.preload = "metadata";
    video.muted = true;
    video.onloadedmetadata = () => finish(Number.isFinite(video.duration) ? video.duration : 0);
    video.onerror = () => finish(0);
    video.src = url;
  });
}

/**
 * Extract one CHUNK_SECONDS window of audio starting at startSeconds.
 * Returns null when the window contains no meaningful audio (< 1 KB output),
 * which the caller treats the same way TAOS-LITE does: a gap, not an error —
 * unless it's the first chunk, where it means "no audio track".
 */
export async function extractAudioChunk(
  file: File,
  startSeconds: number,
  onLog?: (line: string) => void
): Promise<Uint8Array | null> {
  const ffmpeg = await getFFmpeg(onLog);
  const inputPath = await mountInput(ffmpeg, file);
  const outName = `chunk-${startSeconds}.mp3`;
  const args = [
    "-hide_banner",
    "-nostdin",
    // -ss before -i: fast keyframe seek on the demuxer, essential for hour-3
    // of a long file. Audio-only output, so keyframe imprecision is moot.
    "-ss", String(startSeconds),
    "-t", String(CHUNK_SECONDS),
    "-i", inputPath,
    "-vn",
    "-acodec", "libmp3lame",
    "-ab", "64k",
    "-ar", "16000",
    "-ac", "1",
    "-y",
    outName
  ];
  const code = await ffmpeg.exec(args);
  if (code !== 0) {
    throw new Error(`ffmpeg exited with code ${code} extracting audio at ${startSeconds}s.`);
  }
  const data = (await ffmpeg.readFile(outName)) as Uint8Array;
  await ffmpeg.deleteFile(outName).catch(() => {});
  if (data.length < 1024) return null;
  return data;
}

/**
 * Burn the captions (an SRT string) into the video — a re-encode with libass,
 * which the ffmpeg.wasm core ships. Output plays anywhere with the captions
 * always visible; no CC toggle for the recipient to find. Width is capped at
 * 1280 for encode speed — wasm x264 is single-threaded, expect ~2–5× the
 * clip's duration. onProgress receives 0..1 derived from ffmpeg's own clock.
 */
export async function burnCaptions(
  file: File,
  srtText: string,
  durationSeconds: number,
  onProgress?: (fraction: number) => void
): Promise<Uint8Array> {
  const ffmpeg = await getFFmpeg();
  const inputPath = await mountInput(ffmpeg, file);

  // libass needs a real font file it can find: bundle DejaVu Sans and point
  // fontsdir at it. Without this, burned lines silently render as boxes.
  await ffmpeg.createDir("/fonts").catch(() => {});
  await ffmpeg.writeFile("/fonts/DejaVuSans.ttf", await fetchFile(fontURL));
  await ffmpeg.writeFile("/captions.srt", new TextEncoder().encode(srtText));

  const progressHandler = ({ message }: { message: string }) => {
    const t = parseFfmpegTime(message);
    if (t !== null && durationSeconds > 0) {
      onProgress?.(Math.min(1, t / durationSeconds));
    }
  };
  ffmpeg.on("log", progressHandler);

  const outName = "captioned.mp4";
  try {
    const code = await ffmpeg.exec([
      "-hide_banner",
      "-nostdin",
      "-i", inputPath,
      "-vf",
      "scale=w='min(1280,iw)':h=-2," +
        "subtitles=f=/captions.srt:fontsdir=/fonts:" +
        "force_style='FontName=DejaVu Sans,Outline=1,Shadow=0'",
      "-c:v", "libx264",
      "-preset", "ultrafast",
      "-crf", "23",
      "-pix_fmt", "yuv420p",
      // Always re-encode audio: cheap, and sidesteps copy-incompatible codecs.
      "-c:a", "aac",
      "-b:a", "128k",
      "-y",
      outName
    ]);
    if (code !== 0) {
      throw new Error(`ffmpeg exited with code ${code} burning captions.`);
    }
    const data = (await ffmpeg.readFile(outName)) as Uint8Array;
    if (data.length < 1024) {
      throw new Error("The captioned video came out empty.");
    }
    return data;
  } finally {
    ffmpeg.off("log", progressHandler);
    await ffmpeg.deleteFile(outName).catch(() => {});
    await ffmpeg.deleteFile("/captions.srt").catch(() => {});
  }
}

/**
 * Pull a single frame out of a produced video as PNG — lets the app (and its
 * tests) verify a burn visually without <video>, which Chrome defers loading
 * in background tabs.
 */
export async function extractFrame(videoBytes: Uint8Array, atSeconds: number): Promise<Uint8Array> {
  const ffmpeg = await getFFmpeg();
  await ffmpeg.writeFile("/frame-src.mp4", videoBytes);
  try {
    const code = await ffmpeg.exec([
      "-hide_banner", "-nostdin",
      "-ss", String(atSeconds),
      "-i", "/frame-src.mp4",
      "-frames:v", "1",
      "-y", "/frame.png"
    ]);
    if (code !== 0) throw new Error(`ffmpeg exited with code ${code} extracting a frame.`);
    return (await ffmpeg.readFile("/frame.png")) as Uint8Array;
  } finally {
    await ffmpeg.deleteFile("/frame-src.mp4").catch(() => {});
    await ffmpeg.deleteFile("/frame.png").catch(() => {});
  }
}

/**
 * Hard-cancel whatever ffmpeg is doing by killing the worker. The next call
 * to any extraction/burn re-loads a fresh instance (and re-mounts the input).
 */
export function terminateFfmpeg(): void {
  if (!ffmpegSingleton) return;
  try {
    ffmpegSingleton.terminate();
  } catch {
    /* already dead */
  }
  ffmpegSingleton = null;
  mountedFor = null;
  mountedPath = "";
}

// Mount (or fall back to copying) the input file once per FFmpeg instance.
let mountedFor: File | null = null;
let mountedPath = "";

async function mountInput(ffmpeg: FFmpeg, file: File): Promise<string> {
  if (mountedFor === file) return mountedPath;
  if (mountedFor) {
    await ffmpeg.unmount(MOUNT_DIR).catch(() => {});
    if (mountedPath === "/input") await ffmpeg.deleteFile("/input").catch(() => {});
    mountedFor = null;
  }
  try {
    await ffmpeg.createDir(MOUNT_DIR).catch(() => {});
    // WORKERFS: ffmpeg reads straight from the File on demand — no copy.
    await ffmpeg.mount("WORKERFS" as never, { files: [file] } as never, MOUNT_DIR);
    mountedPath = `${MOUNT_DIR}/${file.name}`;
  } catch {
    // Fallback: copy into wasm memory. Fine for phone-sized files; the mount
    // path above is what makes the multi-GB case work.
    await ffmpeg.writeFile("/input", await fetchFile(file));
    mountedPath = "/input";
  }
  mountedFor = file;
  return mountedPath;
}
