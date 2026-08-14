import { defineConfig } from "vite";

export default defineConfig({
  // ffmpeg.wasm's worker loader breaks under Vite's dep pre-bundling — the
  // worker chunk gets inlined away and FFmpeg.load() hangs. Standard fix.
  optimizeDeps: {
    exclude: ["@ffmpeg/ffmpeg", "@ffmpeg/util"]
  },
  build: {
    target: "es2022"
  }
});
