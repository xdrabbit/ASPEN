// Fence for the SRT/VTT formats — same behaviors tests/video-captions.test.ts
// pins in TAOS-LITE. A comma-vs-dot slip in timestamps silently fails to load
// in some players.
import { describe, expect, it } from "vitest";
import {
  batchSegments,
  formatSrtTimestamp,
  formatVttTimestamp,
  parseSrt,
  toSrt,
  toVtt,
  whisperLanguageToCode,
  type CaptionSegment
} from "../src/captions";

const segments: CaptionSegment[] = [
  { start: 0, end: 2.5, text: "Hello there.", translation: "Hola." },
  { start: 3661.25, end: 3663, text: "One hour in.", translation: "Una hora después." }
];

describe("timestamps", () => {
  it("SRT uses a comma before milliseconds", () => {
    expect(formatSrtTimestamp(3661.25)).toBe("01:01:01,250");
  });
  it("VTT uses a dot before milliseconds", () => {
    expect(formatVttTimestamp(3661.25)).toBe("01:01:01.250");
  });
  it("handles hour-plus times — the whole point of ASPEN", () => {
    expect(formatSrtTimestamp(2 * 3600 + 34 * 60 + 56.789)).toBe("02:34:56,789");
  });
});

describe("toSrt", () => {
  it("renders numbered cues with the translated track by default", () => {
    const srt = toSrt(segments);
    expect(srt).toContain("1\n00:00:00,000 --> 00:00:02,500\nHola.");
    expect(srt).toContain("2\n01:01:01,250 --> 01:01:03,000\nUna hora después.");
  });
  it("can render the original track", () => {
    expect(toSrt(segments, "original")).toContain("Hello there.");
  });
});

describe("toVtt", () => {
  it("starts with the WEBVTT header and uses dots", () => {
    const vtt = toVtt(segments);
    expect(vtt.startsWith("WEBVTT\n")).toBe(true);
    expect(vtt).toContain("01:01:01.250 --> 01:01:03.000\nUna hora después.");
  });
});

describe("batchSegments", () => {
  it("splits on the character budget", () => {
    const texts = ["a".repeat(3000), "b".repeat(3000), "c"];
    const batches = batchSegments(texts, 4000, 60);
    // 3000+3000 blows the budget → split; "c" (1 char) still fits with "b".
    expect(batches.length).toBe(2);
    expect(batches[1].offset).toBe(1);
    expect(batches[1].texts.length).toBe(2);
  });
  it("caps batch size", () => {
    const texts = Array.from({ length: 130 }, () => "hi");
    const batches = batchSegments(texts, 4000, 60);
    expect(batches.map((b) => b.texts.length)).toEqual([60, 60, 10]);
  });
});

describe("parseSrt", () => {
  it("round-trips what toSrt writes", () => {
    const parsed = parseSrt(toSrt(segments));
    expect(parsed.length).toBe(2);
    expect(parsed[0]).toMatchObject({ start: 0, end: 2.5, text: "Hola." });
    expect(parsed[1].start).toBeCloseTo(3661.25);
  });
  it("tolerates missing index lines, CRLF, and dot timestamps", () => {
    const raw = "00:00:01.500 --> 00:00:03.000\r\nHola\r\n\r\n2\r\n00:00:04,000 --> 00:00:05,000\r\nAdiós\r\n";
    const parsed = parseSrt(raw);
    expect(parsed.length).toBe(2);
    expect(parsed[0]).toMatchObject({ text: "Hola" });
    expect(parsed[0].start).toBeCloseTo(1.5);
    expect(parsed[1].text).toBe("Adiós");
  });
  it("skips malformed blocks instead of failing", () => {
    expect(parseSrt("garbage\n\n1\n00:00:01,000 --> 00:00:02,000\nOk\n")).toHaveLength(1);
  });
});

describe("parseFfmpegTime", () => {
  it("reads the encode position from a progress line", async () => {
    const { parseFfmpegTime } = await import("../src/ffmpegLog");
    expect(
      parseFfmpegTime("frame=  100 fps= 25 q=23.0 size=  256kB time=01:02:03.45 bitrate= 349.5kbits/s")
    ).toBeCloseTo(3723.45);
    expect(parseFfmpegTime("size=      48kB time=00:00:06.04 bitrate=  65.3kbits/s")).toBeCloseTo(6.04);
    expect(parseFfmpegTime("Stream #0:0: Video: h264")).toBeNull();
  });
});

describe("whisperLanguageToCode", () => {
  it("maps names and falls back to en", () => {
    expect(whisperLanguageToCode("Spanish")).toBe("es");
    expect(whisperLanguageToCode("klingon")).toBe("en");
    expect(whisperLanguageToCode(undefined)).toBe("en");
  });
});
