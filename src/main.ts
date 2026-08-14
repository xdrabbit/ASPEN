// ASPEN — standalone in-browser video captioner (EN⇄ES, any length).
// Pipeline per video: probe duration → for each 20-min window: extract audio
// (ffmpeg.wasm) → transcribe (whisper-1, timestamps offset to video clock) →
// translate in batches (gpt-4.1) → SRT/VTT downloads + overlay preview.

import "./style.css";
import { CHUNK_SECONDS, extractAudioChunk, probeDuration } from "./audio";
import { toSrt, toVtt, type CaptionSegment } from "./captions";
import { getLanguageLabel, LANGUAGE_LABELS } from "./prompts";
import { transcribeChunk, translateSegments } from "./openai";

const KEY_STORAGE = "aspen.openaiKey";

const $ = <T extends HTMLElement>(sel: string): T => {
  const el = document.querySelector<T>(sel);
  if (!el) throw new Error(`Missing element: ${sel}`);
  return el;
};

const apiKeyInput = $<HTMLInputElement>("#api-key");
const targetSelect = $<HTMLSelectElement>("#target-language");
const dropZone = $<HTMLDivElement>("#drop-zone");
const fileInput = $<HTMLInputElement>("#file-input");
const dropText = dropZone.querySelector<HTMLSpanElement>(".drop-text")!;
const estimateEl = $<HTMLParagraphElement>("#estimate");
const startBtn = $<HTMLButtonElement>("#start-btn");
const setupCard = $<HTMLElement>("#setup-card");
const progressCard = $<HTMLElement>("#progress-card");
const progressFill = $<HTMLDivElement>("#progress-fill");
const statusLine = $<HTMLParagraphElement>("#status-line");
const cancelBtn = $<HTMLButtonElement>("#cancel-btn");
const resultCard = $<HTMLElement>("#result-card");
const player = $<HTMLVideoElement>("#player");
const overlay = $<HTMLDivElement>("#caption-overlay");
const warningsEl = $<HTMLDivElement>("#warnings");
const actionsEl = $<HTMLDivElement>("#actions");
const shareBtn = $<HTMLButtonElement>("#share-btn");
const resetBtn = $<HTMLButtonElement>("#reset-btn");

let selectedFile: File | null = null;
let selectedDuration = 0;
let cancelled = false;
let result: {
  segments: CaptionSegment[];
  sameLanguage: boolean;
  baseName: string;
} | null = null;

// --- setup form ------------------------------------------------------------

apiKeyInput.value = localStorage.getItem(KEY_STORAGE) ?? "";
apiKeyInput.addEventListener("change", () => {
  localStorage.setItem(KEY_STORAGE, apiKeyInput.value.trim());
  refreshStartState();
});
apiKeyInput.addEventListener("input", refreshStartState);

dropZone.addEventListener("click", () => fileInput.click());
dropZone.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") fileInput.click();
});
dropZone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropZone.classList.add("dragover");
});
dropZone.addEventListener("dragleave", () => dropZone.classList.remove("dragover"));
dropZone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropZone.classList.remove("dragover");
  const file = e.dataTransfer?.files?.[0];
  if (file) void pickFile(file);
});
fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0];
  if (file) void pickFile(file);
});

async function pickFile(file: File): Promise<void> {
  selectedFile = file;
  selectedDuration = 0;
  dropZone.classList.add("has-file");
  dropText.textContent = file.name;
  estimateEl.hidden = true;
  refreshStartState();
  selectedDuration = await probeDuration(file);
  if (selectedDuration > 0) {
    const minutes = selectedDuration / 60;
    // whisper-1 is $0.006/min; translation is small change next to it.
    const cost = minutes * 0.006;
    estimateEl.textContent =
      `${formatClock(selectedDuration)} · ~${Math.ceil(selectedDuration / CHUNK_SECONDS)} chunk(s) · ` +
      `est. transcription cost ~$${cost < 0.01 ? "0.01" : cost.toFixed(2)}`;
  } else {
    estimateEl.textContent =
      "Couldn't read a duration up front — it will be processed in 20-minute chunks to the end.";
  }
  estimateEl.hidden = false;
  refreshStartState();
}

function refreshStartState(): void {
  startBtn.disabled = !(selectedFile && apiKeyInput.value.trim().startsWith("sk-"));
}

// --- pipeline ----------------------------------------------------------------

startBtn.addEventListener("click", () => void run());
cancelBtn.addEventListener("click", () => {
  cancelled = true;
  statusLine.textContent = "Cancelling after the current step…";
});
resetBtn.addEventListener("click", () => {
  resultCard.hidden = true;
  setupCard.hidden = false;
  player.pause();
  player.removeAttribute("src");
  result = null;
});

function setProgress(fraction: number, message: string): void {
  progressFill.style.width = `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`;
  statusLine.textContent = message;
  statusLine.classList.remove("error");
}

function fail(message: string): void {
  statusLine.textContent = message;
  statusLine.classList.add("error");
  progressFill.style.width = "0%";
  cancelBtn.textContent = "Back";
}

async function run(): Promise<void> {
  const file = selectedFile;
  const apiKey = apiKeyInput.value.trim();
  if (!file || !apiKey) return;

  cancelled = false;
  cancelBtn.textContent = "Cancel";
  setupCard.hidden = true;
  resultCard.hidden = true;
  progressCard.hidden = false;
  setProgress(0.02, "Reading video…");

  try {
    const duration = selectedDuration || (await probeDuration(file));
    // Unknown duration (background-tab probe stall, exotic container): walk
    // chunk by chunk until extraction runs dry. The cap is a runaway fence —
    // 120 chunks is 40 hours of video.
    const chunkCount = duration > 0 ? Math.max(1, Math.ceil(duration / CHUNK_SECONDS)) : 0;
    const maxChunks = chunkCount || 120;
    const countLabel = chunkCount ? String(chunkCount) : "?";

    // Progress budget: extraction+transcription own 0→0.8, translation 0.8→1.
    const segments: CaptionSegment[] = [];
    let detected = "en";
    let tail = "";
    for (let i = 0; i < maxChunks; i += 1) {
      if (cancelled) return void backToSetup();
      const start = i * CHUNK_SECONDS;
      const baseFrac = (chunkCount ? i / chunkCount : i / (i + 2)) * 0.8;
      setProgress(baseFrac + 0.02, `Extracting audio · part ${i + 1} of ${countLabel}…`);
      let audio: Uint8Array | null = null;
      try {
        audio = await extractAudioChunk(file, start);
      } catch (err) {
        // Seeking past EOF on an unknown-duration file errors out — that IS
        // the end. A failure on the first chunk is a real error either way.
        if (i === 0 || chunkCount) throw err;
        break;
      }
      if (!audio) {
        if (i === 0) {
          // Same bilingual message as TAOS-LITE: first chunk empty = no audio track.
          throw new Error("No audio track was found in that video. · No se encontró audio en ese video.");
        }
        if (!chunkCount) break; // unknown duration: an empty window means we're past the end
        continue; // known duration: silence in a later window is a gap, not an error
      }
      if (cancelled) return void backToSetup();
      setProgress(baseFrac + 0.4 / (chunkCount || 3), `Transcribing · part ${i + 1} of ${countLabel}…`);
      const chunk = await transcribeChunk(apiKey, audio, start, tail);
      if (i === 0) detected = chunk.languageCode;
      tail = chunk.tailText;
      segments.push(...chunk.segments);
    }

    if (segments.length === 0) {
      throw new Error("No speech was heard in that video. · No se escuchó voz en ese video.");
    }

    // Auto direction is the EN↔ES promise: English videos get Spanish
    // captions; Spanish (or anything else) gets English.
    const targetRaw = targetSelect.value;
    const target = targetRaw === "auto" ? (detected === "en" ? "es" : "en") : targetRaw;
    const sameLanguage = target === detected;

    let warnings: string[] = [];
    if (!sameLanguage) {
      const known = detected in LANGUAGE_LABELS ? getLanguageLabel(detected) : detected;
      warnings = await translateSegments(
        apiKey,
        segments,
        known,
        getLanguageLabel(target),
        ({ done, total }) => setProgress(0.8 + (done / total) * 0.19, `Translating · batch ${done} of ${total}…`)
      );
    }

    if (cancelled) return void backToSetup();
    setProgress(1, "Done.");
    result = {
      segments,
      sameLanguage,
      baseName: file.name.replace(/\.[^.]+$/, "") || "captions"
    };
    showResult(file, warnings);
  } catch (error) {
    if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")) {
      fail("A request to OpenAI took too long. Check your connection and try again.");
      return;
    }
    fail(error instanceof Error ? error.message : "Something went wrong.");
  }
}

function backToSetup(): void {
  progressCard.hidden = true;
  setupCard.hidden = false;
}

// --- results ---------------------------------------------------------------

function showResult(file: File, warnings: string[]): void {
  progressCard.hidden = true;
  resultCard.hidden = false;

  player.src = URL.createObjectURL(file);
  installOverlay();

  warningsEl.hidden = warnings.length === 0;
  warningsEl.innerHTML = "";
  for (const w of warnings) {
    const p = document.createElement("p");
    p.textContent = w;
    warningsEl.appendChild(p);
  }

  shareBtn.hidden = typeof navigator.share !== "function";
}

// Overlay driven by timeupdate: translation prominent, original beneath —
// the same reading TAOS-LITE's player gives.
function installOverlay(): void {
  player.ontimeupdate = () => {
    if (!result) return;
    const t = player.currentTime;
    const active = result.segments.find((s) => t >= s.start && t <= Math.max(s.end, s.start + 0.5));
    overlay.innerHTML = "";
    if (!active) return;
    const shown = active.translation?.trim() || active.text;
    const main = document.createElement("div");
    main.className = "cue-translation";
    main.textContent = shown;
    overlay.appendChild(main);
    if (active.translation?.trim() && active.translation.trim() !== active.text.trim()) {
      const orig = document.createElement("div");
      orig.className = "cue-original";
      orig.textContent = active.text;
      overlay.appendChild(orig);
    }
  };
}

function captionFile(kind: string): { name: string; text: string; mime: string } | null {
  if (!result) return null;
  const [format, track] = kind.split("-") as ["srt" | "vtt", "translation" | "original"];
  const text = format === "srt" ? toSrt(result.segments, track) : toVtt(result.segments, track);
  const suffix = track === "translation" ? "translated" : "original";
  return {
    name: `${result.baseName}.${suffix}.${format}`,
    text,
    mime: format === "vtt" ? "text/vtt" : "application/x-subrip"
  };
}

actionsEl.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-dl]");
  if (!btn) return;
  const file = captionFile(btn.dataset.dl!);
  if (!file) return;
  const url = URL.createObjectURL(new Blob([file.text], { type: file.mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = file.name;
  a.click();
  URL.revokeObjectURL(url);
});

// Native share sheet for the caption files — the #18 behavior, standalone.
shareBtn.addEventListener("click", async () => {
  const srt = captionFile("srt-translation");
  if (!srt) return;
  const shareFile = new File([srt.text], srt.name, { type: "text/plain" });
  try {
    if (navigator.canShare?.({ files: [shareFile] })) {
      await navigator.share({ files: [shareFile], title: srt.name });
    } else {
      await navigator.share({ title: srt.name, text: srt.text.slice(0, 20000) });
    }
  } catch {
    /* user dismissed the sheet — not an error */
  }
});

function formatClock(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return h > 0 ? `${h}h ${m}m ${s}s` : `${m}m ${s}s`;
}
