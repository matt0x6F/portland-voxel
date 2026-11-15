import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  worker: { format: 'es' },
  build: { chunkSizeWarningLimit: 2000 },
  // the live data (worker/index.ts): run `pnpm dev:api` beside `pnpm dev`; without it the map runs on its timetable
  server: { proxy: { '/api': 'http://localhost:8787' } },
});
