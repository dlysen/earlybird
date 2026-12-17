import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// EarlyBird user page: a static site (approve, risk, gas credit, positions, exit). No backend.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  base: './',
  server: { port: 5180 },
  preview: { port: 5180 },
  build: { sourcemap: false, chunkSizeWarningLimit: 1200 },
});
