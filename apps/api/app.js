// apps/api/app.js
//
// Builds and returns the Express app — no `listen()` here. Split from
// server.js so supertest (commits 7/8's isolation suites) can exercise
// real routes without a bound port or a running socket.io server.
// server.js imports this, creates the http server, attaches socket.io,
// and listens.

import express from 'express';
import cookieParser from 'cookie-parser';
import { corsMiddleware } from './lib/cors.js';
import { errorMiddleware, notFound } from './lib/errors.js';
import buyerAuthRoutes from './routes/buyer/auth.js';
import buyerOrgRoutes from './routes/buyer/org.js';
import { orgInvitesRouter, publicInvitesRouter } from './routes/buyer/invites.js';
import buyerNegotiationRoutes from './routes/buyer/negotiations.js';
import buyerIssueRoutes from './routes/buyer/issues.js';
import buyerMessageRoutes from './routes/buyer/messages.js';
import supplierAccessRoutes from './routes/supplier/access.js';
import supplierNegotiationRoutes from './routes/supplier/negotiation.js';
import resendWebhookRoutes from './routes/webhooks/resend.js';

export function createApp() {
  const app = express();

  app.set('trust proxy', 1);
  app.use(corsMiddleware);
  // `verify` captures the exact request bytes onto req.rawBody alongside
  // the normal parsed req.body — routes/webhooks/resend.js needs the raw
  // bytes for signature verification (re-serializing the parsed JSON is
  // not guaranteed to reproduce what was actually signed), and every
  // other route can keep using req.body exactly as before.
  app.use(express.json({
    limit: '1mb',
    verify: (req, res, buf) => { req.rawBody = buf; },
  }));
  app.use(cookieParser());

  app.get('/api/health', (req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.use('/api/webhooks/resend', resendWebhookRoutes);
  app.use('/api/auth', buyerAuthRoutes);
  app.use('/api/org/invites', orgInvitesRouter);
  app.use('/api/org', buyerOrgRoutes);
  app.use('/api/invites', publicInvitesRouter);
  // Mounted before the general /:id routes so the sub-resource paths
  // resolve their own routers; Express's single-segment :id param
  // wouldn't actually collide with a two-segment path like
  // /:id/issues, but there's no reason to rely on that.
  app.use('/api/negotiations/:id/issues', buyerIssueRoutes);
  app.use('/api/negotiations/:id/messages', buyerMessageRoutes);
  app.use('/api/negotiations', buyerNegotiationRoutes);
  app.use('/api/supplier/access', supplierAccessRoutes);
  app.use('/api/supplier/negotiation', supplierNegotiationRoutes);

  // 404 for anything under /api that no route matched, so an unmatched
  // buyer/supplier resource route and an unmatched method both produce
  // the same JSON error shape as everything else, not Express's default
  // HTML 404 page. This is also what makes a missing verb (e.g. no PUT
  // route registered) indistinguishable from Express's own routing 404 —
  // exactly the case the 404-matrix control in commit 7's isolation test
  // exists to catch, by asserting org A's own ids are NOT 404.
  app.use('/api', (req, res, next) => {
    next(notFound('Route'));
  });

  app.use(errorMiddleware);

  return app;
}
