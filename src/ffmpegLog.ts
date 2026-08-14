// Pure helper: progress for a burn-in encode comes from ffmpeg's stderr lines
// ("frame= 123 ... time=00:01:02.34 ..."). Kept dependency-free so the test
// suite can fence the parsing without touching wasm.

const TIME_RE = /\btime=(\d+):(\d{2}):(\d{2})\.(\d+)/;

/** Extract the encoded-up-to position in seconds from an ffmpeg log line, or null. */
export function parseFfmpegTime(line: string): number | null {
  const m = TIME_RE.exec(line);
  if (!m) return null;
  const [, h, mm, ss, frac] = m;
  return (
    Number(h) * 3600 +
    Number(mm) * 60 +
    Number(ss) +
    Number(`0.${frac}`)
  );
}
