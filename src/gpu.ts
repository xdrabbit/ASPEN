// Optional GPU burn path: a companion burn server (server/burn-server.mjs)
// running on the machine that serves the app — blackbird's RTX 3090 encodes
// with NVENC at hundreds of fps versus wasm's single-threaded crawl. The app
// works fully without it; when /health answers, the UI offers the fast path.

const BURN_PORT = 8737;

function serverBase(): string {
  return `http://${location.hostname}:${BURN_PORT}`;
}

export async function probeBurnServer(): Promise<boolean> {
  try {
    const res = await fetch(`${serverBase()}/health`, {
      signal: AbortSignal.timeout(1500)
    });
    const body = (await res.json()) as { ok?: boolean };
    return res.ok && body.ok === true;
  } catch {
    return false;
  }
}

export interface GpuBurnPhase {
  phase: "uploading" | "encoding";
  fraction: number;
}

/**
 * Burn on the server: create job → stream the video up (XHR for upload
 * progress) → poll progress → fetch the mp4. Throws on any failure; the
 * caller can fall back to the wasm burn.
 */
export async function gpuBurn(
  file: File,
  srtText: string,
  onPhase: (p: GpuBurnPhase) => void
): Promise<Blob> {
  const created = await fetch(`${serverBase()}/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ srt: srtText, filename: file.name })
  });
  const { id } = (await created.json()) as { id?: string };
  if (!created.ok || !id) throw new Error("The burn server rejected the job.");

  onPhase({ phase: "uploading", fraction: 0 });
  await new Promise<void>((resolve, reject) => {
    // XHR instead of fetch: it's the only way to observe upload progress.
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", `${serverBase()}/jobs/${id}/video`);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onPhase({ phase: "uploading", fraction: e.loaded / e.total });
    };
    xhr.onload = () =>
      xhr.status === 200 ? resolve() : reject(new Error(`Upload failed (HTTP ${xhr.status}).`));
    xhr.onerror = () => reject(new Error("Upload to the burn server failed."));
    xhr.send(file);
  });

  onPhase({ phase: "encoding", fraction: 0 });
  for (;;) {
    await new Promise((r) => setTimeout(r, 1000));
    const res = await fetch(`${serverBase()}/jobs/${id}/progress`);
    const p = (await res.json()) as { state: string; fraction: number; error: string | null };
    if (p.state === "error") throw new Error(p.error ?? "GPU burn failed.");
    onPhase({ phase: "encoding", fraction: p.fraction });
    if (p.state === "done") break;
  }

  const result = await fetch(`${serverBase()}/jobs/${id}/result`);
  if (!result.ok) throw new Error("Could not download the burned video.");
  return await result.blob();
}
