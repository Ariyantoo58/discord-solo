import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Dev server proxies the API + websocket to the backend (one origin in production: the backend serves dist/).
export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 18615,
    proxy: {
      "/api": "http://127.0.0.1:18610",
      "/media": "http://127.0.0.1:18610",
      "/ws": { target: "ws://127.0.0.1:18610", ws: true },
    },
  },
  build: { outDir: "dist", sourcemap: false, assetsInlineLimit: 0 },
});
