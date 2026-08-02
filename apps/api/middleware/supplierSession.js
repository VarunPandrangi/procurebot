// apps/api/middleware/supplierSession.js
//
// Resolves the `pb_supplier_session` cookie into
// `req.ctx = { negotiationId, orgId, supplierContactId }`. This is the
// ONLY place a supplier route learns which negotiation it's allowed to
// touch — orgId and negotiationId come from the database row the session
// token resolves to, never from a URL param or request body. There is no
// `:negotiationId` in any supplier route for exactly this reason (see
// routes/supplier/negotiation.js, commit 8): a supplier-supplied id has
// nowhere to be read from, because nothing downstream of this middleware
// ever looks for one.

import { eq } from 'drizzle-orm';
import { withOrgContext, lookupSupplierSession } from '../db/client.js';
import { supplierSessions } from '../db/schema.js';
import { unauthenticated } from '../lib/errors.js';
import { hashToken } from '../services/auth/tokens.js';
import { SUPPLIER_SESSION_COOKIE } from '../lib/cookies.js';

// Takes a plain `{ [cookieName]: value }` map, not `req` — see
// middleware/buyerSession.js#resolveBuyerSession for why: this exact
// function is also what authenticates the socket.io handshake
// (sockets/index.js), which has no Express req to read req.cookies from.
export async function resolveSupplierSession(cookies) {
  const rawToken = cookies?.[SUPPLIER_SESSION_COOKIE];
  if (!rawToken) return null;

  const session = await lookupSupplierSession(hashToken(rawToken));
  if (!session || session.revokedAt || session.expiresAt <= new Date()) return null;

  // Best-effort liveness touch, inside the same org-scoped transaction a
  // route's own work will use — not a second connection held open past
  // this middleware, since withOrgContext closes when its callback
  // returns, same as buyerSession's role lookup.
  await withOrgContext(session.orgId, (tx) =>
    tx.update(supplierSessions).set({ lastSeenAt: new Date() }).where(eq(supplierSessions.id, session.id)),
  );

  return {
    negotiationId: session.negotiationId,
    orgId: session.orgId,
    supplierContactId: session.supplierContactId,
  };
}

export function supplierSession() {
  return async function supplierSessionMiddleware(req, res, next) {
    try {
      const ctx = await resolveSupplierSession(req.cookies);
      if (!ctx) return next(unauthenticated());
      req.ctx = ctx;
      req.withOrg = (fn) => withOrgContext(req.ctx.orgId, fn);
      next();
    } catch (err) {
      next(err);
    }
  };
}
