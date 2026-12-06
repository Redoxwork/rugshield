import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

export default defineConfig({
  plugins: [nodePolyfills({ include: ["buffer", "crypto", "stream", "util", "process"], globals: { Buffer: true, process: true } })],
  server: { fs: { allow: [".."] }, proxy: { "/api": "http://localhost:8787" } },
  build: { chunkSizeWarningLimit: 2000 },
});
