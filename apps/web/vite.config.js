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

import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const apiTarget = env.VITE_API_TARGET || 'http://localhost:5000';

  return {
    plugins: [react()],
    server: {
      port: 5173,
      // Keep the web origin aligned with the API's cookie and CORS settings.
      strictPort: true,
      proxy: {
        '/api': { target: apiTarget, changeOrigin: true },
        '/socket.io': { target: apiTarget, changeOrigin: true, ws: true },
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
  };
});
