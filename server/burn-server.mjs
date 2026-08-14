// ASPEN burn server — optional companion for machines with an NVENC-capable
// GPU (blackbird's RTX 3090). The web app stays standalone; when it can reach
// this server it offers a GPU burn that runs at hundreds of fps instead of
// wasm's single-threaded crawl. Zero npm dependencies; plain Node 18+.
//
//   node server/burn-server.mjs          # listens on 0.0.0.0:8737
//   ASPEN_BURN_PORT=9000 node server/... # custom port
//
// Flow (all CORS-open — this lives on a trusted LAN/Tailscale, same as the
// rest of blackbird's services):
//   POST /jobs                {srt, filename} → {id}
//   PUT  /jobs/:id/video      raw video bytes (streamed to disk) — starts ffmpeg
//   GET  /jobs/:id/progress   {state, fraction, error?}
//   GET  /jobs/:id/result     the finished mp4 (job is deleted afterwards)

import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const PORT = Number(process.env.ASPEN_BURN_PORT) || 8737;
const JOB_TTL_MS = 60 * 60 * 1000; // orphaned jobs are reaped after an hour
const MAX_SRT_BYTES = 5 * 1024 * 1024;

/** @type {Map<string, {dir: string, srtPath: string, videoPath: string, outPath: string, state: string, fraction: number, error: string|null, createdAt: number, filename: string}>} */
const jobs = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.createdAt > JOB_TTL_MS) void destroyJob(id);
  }
}, 60_000).unref();

async function destroyJob(id) {
  const job = jobs.get(id);
  if (!job) return;
  jobs.delete(id);
  await rm(job.dir, { recursive: true, force: true }).catch(() => {});
}

function probeDuration(path) {
  return new Promise((resolve) => {
    const child = spawn("ffprobe", [
      "-v", "error",
      "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1",
      path
    ]);
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", () => resolve(Number.parseFloat(out) || 0));
    child.on("error", () => resolve(0));
  });
}

async function runBurn(job) {
  job.state = "running";
  const duration = await probeDuration(job.videoPath);
  // Native ffmpeg + system fontconfig (no fontsdir gymnastics needed) and the
  // 3090's NVENC. 1080p cap — the GPU doesn't need wasm's 720p concession.
  const args = [
    "-hide_banner", "-nostdin", "-y",
    "-progress", "pipe:1",
    "-i", job.videoPath,
    "-vf",
    "scale=w='min(1920,iw)':h=-2," +
      `subtitles=f=${job.srtPath}:force_style='FontName=DejaVu Sans,Outline=1,Shadow=0'`,
    "-c:v", "h264_nvenc",
    "-preset", "p4",
    "-rc", "vbr",
    "-cq", "23",
    "-b:v", "0",
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-b:a", "128k",
    "-movflags", "+faststart",
    job.outPath
  ];
  const child = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
  let stderrTail = "";
  child.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-2000);
  });
  child.stdout.on("data", (chunk) => {
    // -progress emits key=value lines; out_time_ms is microseconds (sic).
    const m = /out_time_ms=(\d+)/.exec(chunk.toString());
    if (m && duration > 0) {
      job.fraction = Math.min(1, Number(m[1]) / 1e6 / duration);
    }
  });
  child.on("error", (err) => {
    job.state = "error";
    job.error = `ffmpeg failed to start: ${err.message}`;
  });
  child.on("close", async (code) => {
    if (code === 0) {
      const info = await stat(job.outPath).catch(() => null);
      if (info && info.size > 1024) {
        job.fraction = 1;
        job.state = "done";
        return;
      }
    }
    job.state = "error";
    job.error = `ffmpeg exited with code ${code}: ${stderrTail}`;
  });
}

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*"
  });
  res.end(data);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error("Body too large."));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  const parts = url.pathname.split("/").filter(Boolean);

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    });
    res.end();
    return;
  }

  try {
    if (req.method === "GET" && url.pathname === "/health") {
      json(res, 200, { ok: true, service: "aspen-burn", encoder: "h264_nvenc" });
      return;
    }

    if (req.method === "POST" && url.pathname === "/jobs") {
      const body = JSON.parse((await readBody(req, MAX_SRT_BYTES)).toString("utf8"));
      const srt = typeof body.srt === "string" ? body.srt : "";
      if (!srt.trim()) {
        json(res, 400, { error: "Missing srt." });
        return;
      }
      const id = randomUUID();
      const dir = await mkdtemp(join(tmpdir(), "aspen-burn-"));
      const srtPath = join(dir, "captions.srt");
      await (await import("node:fs/promises")).writeFile(srtPath, srt, "utf8");
      jobs.set(id, {
        dir,
        srtPath,
        videoPath: join(dir, "input"),
        outPath: join(dir, "captioned.mp4"),
        state: "awaiting-video",
        fraction: 0,
        error: null,
        createdAt: Date.now(),
        filename: typeof body.filename === "string" ? body.filename : "video.mp4"
      });
      json(res, 200, { id });
      return;
    }

    if (parts[0] === "jobs" && parts.length === 3) {
      const job = jobs.get(parts[1]);
      if (!job) {
        json(res, 404, { error: "No such job." });
        return;
      }

      if (req.method === "PUT" && parts[2] === "video") {
        const out = createWriteStream(job.videoPath);
        req.pipe(out);
        await new Promise((resolve, reject) => {
          out.on("finish", resolve);
          out.on("error", reject);
          req.on("error", reject);
        });
        void runBurn(job);
        json(res, 200, { ok: true });
        return;
      }

      if (req.method === "GET" && parts[2] === "progress") {
        json(res, 200, { state: job.state, fraction: job.fraction, error: job.error });
        return;
      }

      if (req.method === "GET" && parts[2] === "result") {
        if (job.state !== "done") {
          json(res, 409, { error: `Job is ${job.state}.` });
          return;
        }
        const data = await readFile(job.outPath);
        res.writeHead(200, {
          "Content-Type": "video/mp4",
          "Content-Length": data.length,
          "Access-Control-Allow-Origin": "*"
        });
        res.end(data);
        void destroyJob(parts[1]);
        return;
      }
    }

    json(res, 404, { error: "Not found." });
  } catch (error) {
    json(res, 500, { error: error instanceof Error ? error.message : "Server error." });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`ASPEN burn server on http://0.0.0.0:${PORT} (h264_nvenc)`);
});
