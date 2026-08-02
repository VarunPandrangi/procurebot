// apps/api/server.js
//
// Boot only. All actual behavior lives in app.js (routes, middleware,
// error handling) and sockets/index.js (real-time). This file exists
// because supertest needs an Express app with no bound port
// (createApp()), while a real deployment needs an http.Server with
// socket.io attached and listening — the two concerns were split apart
// specifically so commits 7-11's test suites could exercise real routes
// without ever starting this file.
//
// Replaces the legacy CommonJS server.js entirely — see
// docs/AUDIT.md §1.2 for what that file did (unauthenticated sockets,
// `dashboard_code` compared with `=`, GET /api/health returning
// NODE_ENV). None of it is ported; CLAUDE.md's legacy-traps section is
// explicit that this file's job was to describe intended behavior, never
// to be copied.

import 'dotenv/config';
import http from 'node:http';
import { createApp } from './app.js';
import { attachSocketServer } from './sockets/index.js';

const PORT = Number(process.env.PORT || 5000);

const app = createApp();
const httpServer = http.createServer(app);

// Stored on app.locals so route handlers (routes/buyer/messages.js,
// routes/supplier/negotiation.js) can reach it via req.app.locals.io —
// see sockets/emit.js, which no-ops safely when this hasn't run (every
// test file except socket-auth.test.js and concurrency.test.js builds
// its own app via createApp() directly and never attaches a socket
// server at all).
const io = attachSocketServer(httpServer);
app.locals.io = io;

httpServer.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`ProcureBot API listening on port ${PORT}`);
});

function shutdown(signal) {
  // eslint-disable-next-line no-console
  console.log(`${signal} received, shutting down`);
  io.close();
  httpServer.close(() => process.exit(0));
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
