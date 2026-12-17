import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Dev: proxy /api and /ws to the LaunchHunter API (pnpm --filter @lh/api start).
const api = process.env.LH_API ?? 'http://127.0.0.1:8796';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  envDir: false,
  server: {
    port: 5179,
    proxy: {
      '/api': { target: api, rewrite: (p) => p.replace(/^\/api/, '') },
      '/ws': { target: api.replace(/^http/, 'ws'), ws: true },
    },
  },
  preview: {
    port: 5179,
    proxy: {
      '/api': { target: api, rewrite: (p) => p.replace(/^\/api/, '') },
      '/ws': { target: api.replace(/^http/, 'ws'), ws: true },
    },
  },
  build: { sourcemap: false, chunkSizeWarningLimit: 700 },
});
