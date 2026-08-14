# ASPEN 🎬

Standalone, browser-only video captioner. Drop in a video of **any length**,
get EN⇄ES translated closed captions (SRT/VTT) plus an in-page preview with
the captions overlaid. The sibling of TAOS-LITE's `/video` feature, freed from
its serverless limits.

**The video never leaves your machine.** ffmpeg.wasm extracts the audio right
in the browser tab (the file is mounted, not copied — multi-GB files are fine).
Only compressed audio chunks (64 kbps mono) go to OpenAI, using your own API
key, which is stored only in your browser's localStorage.

## How "any length" works

whisper-1 caps uploads at 25 MB (~50 min of audio at our encode). ASPEN slices
the audio into 20-minute chunks (~9.6 MB each), transcribes them sequentially —
each chunk primed with the tail of the previous transcript for continuity —
and offsets the timestamps back onto the video's clock. Translation batches
scale with transcript length (ported from TAOS-LITE, PR #17).

## Run it

```bash
npm install
npm run dev        # local dev at http://localhost:5173
npm run build      # static build in dist/ — host anywhere, no server needed
npm test           # caption-format fence (ported from TAOS-LITE)
```

## Optional: GPU burn server (blackbird's 3090)

The in-tab burn is private but slow (single-threaded wasm x264, ~2–5× the
clip's length). If the machine serving the app has an NVENC-capable GPU:

```bash
npm run burn-server   # listens on 0.0.0.0:8737
```

When the app can reach `http://<same-host>:8737/health` it offers
**⚡ Burn on blackbird GPU** — the video hops across the LAN to the server,
encodes with `h264_nvenc` at hundreds of fps (1080p cap instead of wasm's
720p), and comes back in seconds. Zero npm dependencies; needs system
`ffmpeg` + `ffprobe` with nvenc support.

## Re-burning without re-transcribing

**📄 Load an .srt** on the start screen pairs a video with previously saved
captions and jumps straight to the preview/burn step — no API key, no
whisper cost. Save your SRT downloads; they're the reusable artifact.

## Costs (your OpenAI key)

- Transcription: whisper-1 at $0.006/min → a 2-hour video ≈ $0.72
- Translation: gpt-4.1 on the transcript text — typically well under the
  transcription cost

## Behavior promises (inherited from TAOS-LITE)

- **Auto direction**: English video → Spanish captions; Spanish (or anything
  else) → English. Or force a target.
- **No-guess transcription**: dropouts become gaps, never invented words.
- **Translate-only fence**: a question in a caption gets translated, never
  answered.
- **Resilient batches**: a translation batch that fails twice ships in the
  original language (with a warning) rather than sinking the whole video.
