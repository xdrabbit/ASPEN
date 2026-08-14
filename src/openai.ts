// Direct browser → OpenAI calls with the user's own key (api.openai.com sends
// CORS headers). Pipeline logic mirrors TAOS-LITE app/api/video/process:
// whisper-1 verbose_json for timestamped segments, gpt-4.1 JSON-mode batches
// for translation, one retry per batch, failed batches ship untranslated.

import { batchSegments, whisperLanguageToCode, type CaptionSegment } from "./captions";
import { buildCaptionTranslationInstructions, STT_NO_GUESS_RULE } from "./prompts";

const TRANSCRIBE_TIMEOUT_MS = 300000; // browser tab, no serverless ceiling — be generous
const TRANSLATE_TIMEOUT_MS = 120000;

export const STT_MODEL = "whisper-1"; // only whisper-1 returns segment timestamps
export const TRANSLATE_MODEL = "gpt-4.1"; // full 4.1, same fidelity rationale as TAOS-LITE

export interface WhisperChunkResult {
  languageCode: string;
  segments: CaptionSegment[];
  /** Tail of the transcript text, used to prime the next chunk for continuity. */
  tailText: string;
}

/**
 * Transcribe one audio chunk; timestamps come back offset to the full video's
 * clock via startSeconds. `previousTail` primes whisper with the end of the
 * prior chunk so sentences that straddle a boundary keep their thread.
 */
export async function transcribeChunk(
  apiKey: string,
  audioBytes: Uint8Array,
  startSeconds: number,
  previousTail: string
): Promise<WhisperChunkResult> {
  const form = new FormData();
  form.append(
    "file",
    new File([audioBytes.slice().buffer as ArrayBuffer], "audio.mp3", { type: "audio/mpeg" })
  );
  form.append("model", STT_MODEL);
  form.append("response_format", "verbose_json");
  form.append("timestamp_granularities[]", "segment");
  // Same no-guess fence as every transcription in TAOS-LITE (Liz, 7/27).
  // Whisper's prompt doubles as rolling context: append the previous chunk's
  // tail so a sentence cut at the 20-minute boundary stays coherent.
  const contextSuffix = previousTail ? ` …${previousTail}` : "";
  form.append("prompt", `Transcribe verbatim with natural punctuation. ${STT_NO_GUESS_RULE}${contextSuffix}`);

  const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS)
  });
  const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const detail =
      payload && typeof payload === "object" ? JSON.stringify(payload).slice(0, 400) : `HTTP ${res.status}`;
    throw new Error(`Transcription failed: ${detail}`);
  }

  const rawSegments = Array.isArray(payload?.segments) ? payload.segments : [];
  const segments: CaptionSegment[] = [];
  for (const raw of rawSegments) {
    const seg = raw as Record<string, unknown>;
    const start = typeof seg.start === "number" ? seg.start : NaN;
    const end = typeof seg.end === "number" ? seg.end : NaN;
    const text = typeof seg.text === "string" ? seg.text.trim() : "";
    if (Number.isFinite(start) && Number.isFinite(end) && text) {
      segments.push({ start: start + startSeconds, end: end + startSeconds, text });
    }
  }

  const joined = segments.map((s) => s.text).join(" ");
  return {
    languageCode: whisperLanguageToCode(
      typeof payload?.language === "string" ? payload.language : undefined
    ),
    segments,
    // Whisper's prompt window is ~224 tokens; a ~400-char tail fits with the
    // rules and keeps the most recent context.
    tailText: joined.slice(-400)
  };
}

async function translateBatch(
  apiKey: string,
  lines: string[],
  sourceLabel: string,
  targetLabel: string
): Promise<string[]> {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: TRANSLATE_MODEL,
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: buildCaptionTranslationInstructions(sourceLabel, targetLabel) },
        { role: "user", content: JSON.stringify({ lines }) }
      ]
    }),
    signal: AbortSignal.timeout(TRANSLATE_TIMEOUT_MS)
  });
  const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const detail =
      payload && typeof payload === "object" ? JSON.stringify(payload).slice(0, 400) : `HTTP ${res.status}`;
    throw new Error(`Translation failed: ${detail}`);
  }
  const content =
    (payload as { choices?: { message?: { content?: string } }[] })?.choices?.[0]?.message?.content ?? "";
  const parsed = JSON.parse(content) as { lines?: unknown };
  const translated = Array.isArray(parsed.lines)
    ? parsed.lines.map((l) => (typeof l === "string" ? l : ""))
    : [];
  if (translated.length !== lines.length) {
    throw new Error(`Batch came back with ${translated.length} lines, expected ${lines.length}.`);
  }
  return translated;
}

export interface TranslateProgress {
  done: number;
  total: number;
}

/**
 * Translate all segments in place. Same policy as TAOS-LITE: one retry per
 * batch; a batch that fails twice ships untranslated (original text) rather
 * than sinking the whole video. Returns human-readable warnings.
 */
export async function translateSegments(
  apiKey: string,
  segments: CaptionSegment[],
  sourceLabel: string,
  targetLabel: string,
  onProgress?: (p: TranslateProgress) => void
): Promise<string[]> {
  const warnings: string[] = [];
  const batches = batchSegments(segments.map((s) => s.text));
  let done = 0;
  onProgress?.({ done, total: batches.length });
  await Promise.all(
    batches.map(async (batch) => {
      let translated: string[] | null = null;
      for (let attempt = 0; attempt < 2 && !translated; attempt += 1) {
        try {
          translated = await translateBatch(apiKey, batch.texts, sourceLabel, targetLabel);
        } catch {
          translated = null;
        }
      }
      if (translated) {
        translated.forEach((line, i) => {
          segments[batch.offset + i].translation = line;
        });
      } else {
        warnings.push(
          `Captions ${batch.offset + 1}–${batch.offset + batch.texts.length} could not be translated and are shown in the original language.`
        );
      }
      done += 1;
      onProgress?.({ done, total: batches.length });
    })
  );
  return warnings;
}
