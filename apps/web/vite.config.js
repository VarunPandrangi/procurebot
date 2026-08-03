// apps/web/vite.config.js
//
// The proxy is the important part. Everything the browser talks to is
// http://localhost:5173, so /api and /socket.io are SAME-ORIGIN in dev.
// That matters for more than convenience:
//
//   - The session cookies (pb_session, pb_supplier_session) are httpOnly
//     with sameSite=lax and no `secure` outside production. Same-origin
//     means they are simply sent, with no CORS preflight and no
//     third-party-cookie question.
//   - apps/api/lib/cors.js allows exactly one origin and permits only the
//     Content-Type request header. Going through the proxy means the
//     frontend never has to negotiate that at all.
//   - socket.io needs ws:true or the upgrade request 404s and the client
//     silently falls back to long-polling.

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const API_TARGET = process.env.VITE_API_TARGET || 'http://localhost:5000';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Fail loudly rather than silently moving to 5174 — WEB_ORIGIN on the
    // API side defaults to :5173, and a shifted port turns into a
    // confusing CORS/cookie failure at the worst moment.
    strictPort: true,
    proxy: {
      '/api': { target: API_TARGET, changeOrigin: true },
      '/socket.io': { target: API_TARGET, changeOrigin: true, ws: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.js'],
  },
});
