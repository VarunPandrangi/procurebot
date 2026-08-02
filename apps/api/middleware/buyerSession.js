// apps/api/middleware/buyerSession.js
//
// Resolves the `pb_session` cookie into `req.ctx = { userId, orgId, role,
// emailVerified, sessionId }`. This is the ONLY place req.ctx is
// constructed for buyer routes — handlers read tenancy from req.ctx and
// nowhere else (apps/api/CLAUDE.md's request lifecycle).
//
// Two sequential transactions, not one, and that's a real constraint, not
// a style choice: `user_sessions` carries no RLS (must be readable before
// any org context exists), but `memberships` — the table that actually
// answers "what role does this user have in this org" — IS RLS-scoped to
// org_id (drizzle/0001_row_level_security.sql). There is no single
// transaction that can read both without first knowing the org, and the
// whole point of reading the session is to learn the org. So: identity
// context resolves the session (and, via a join, the user's
// emailVerifiedAt — `users` also carries no RLS), then an org-scoped
// transaction, opened with the org the session names, resolves the role.
//
// Both transactions are short-lived and closed before `next()` runs —
// req.withOrg below opens a THIRD, separate transaction per unit of work
// a handler actually does. Never nest a `withOrgContext` call inside
// another; each holds a pooled connection for its callback's lifetime,
// and with DB_POOL_MAX defaulting to 10, nested calls are how a handful
// of concurrent requests deadlocks the pool instead of just failing one
// request.

import { eq, and } from 'drizzle-orm';
import { withIdentityContext, withOrgContext } from '../db/client.js';
import { userSessions, users, memberships } from '../db/schema.js';
import { BUYER_SESSION_COOKIE } from '../lib/cookies.js';
import { AppError, unauthenticated } from '../lib/errors.js';
import { hashToken } from '../services/auth/tokens.js';

/**
 * Resolves a `{ [cookieName]: value }` map — Express's `req.cookies`, or
 * the object sockets/index.js parses from the handshake's raw Cookie
 * header — to `{ ctx, session }` or `null`. Takes a plain cookie map
 * rather than `req` so the identical resolution runs for the socket.io
 * handshake, which has no Express `req`: CLAUDE.md requires "the same
 * session resolution" there, and this is what makes that literally the
 * same function, not a parallel reimplementation that could drift.
 */
export async function resolveBuyerSession(cookies) {
  const rawToken = cookies?.[BUYER_SESSION_COOKIE];
  if (!rawToken) return null;
  const tokenHash = hashToken(rawToken);

  const [row] = await withIdentityContext((tx) =>
    tx.select({
      session: userSessions,
      emailVerifiedAt: users.emailVerifiedAt,
    })
      .from(userSessions)
      .innerJoin(users, eq(users.id, userSessions.userId))
      .where(eq(userSessions.sessionTokenHash, tokenHash)),
  );
  if (!row) return null;
  const { session, emailVerifiedAt } = row;
  if (session.revokedAt || session.expiresAt <= new Date()) return null;

  const [membership] = await withOrgContext(session.activeOrgId, (tx) =>
    tx.select().from(memberships)
      .where(and(eq(memberships.orgId, session.activeOrgId), eq(memberships.userId, session.userId))),
  );
  // A membership can go missing after a session was issued — the user
  // was removed from the org. Treat exactly like no session at all.
  if (!membership) return null;

  return {
    ctx: {
      userId: session.userId,
      orgId: session.activeOrgId,
      role: membership.role,
      emailVerified: Boolean(emailVerifiedAt),
      sessionId: session.id,
    },
    session,
  };
}

/**
 * `{ required }` defaults to true: most buyer routes need a session.
 * Pass `{ required: false }` for routes that behave differently when
 * signed out (none currently, but kept for parity with the supplier
 * side's GET-is-inert pattern).
 */
export function buyerSession({ required = true } = {}) {
  return async function buyerSessionMiddleware(req, res, next) {
    try {
      const resolved = await resolveBuyerSession(req.cookies);
      if (!resolved) {
        if (required) return next(unauthenticated());
        req.ctx = null;
        req.withOrg = null;
        return next();
      }
      req.ctx = resolved.ctx;
      req.withOrg = (fn) => withOrgContext(req.ctx.orgId, fn);
      next();
    } catch (err) {
      next(err);
    }
  };
}

/** Belonging to the org is not permission — verify role for privileged operations. */
export function requireRole(...roles) {
  return function requireRoleMiddleware(req, res, next) {
    if (!req.ctx) return next(unauthenticated());
    if (!roles.includes(req.ctx.role)) {
      return next(new AppError('FORBIDDEN', 'Your role does not permit this action.', 403));
    }
    next();
  };
}

/** Gates exactly two operations per docs/DESIGN-PRINCIPLES.md: inviting a teammate, sending a real negotiation. */
export function requireVerifiedEmail(req, res, next) {
  if (!req.ctx) return next(unauthenticated());
  if (!req.ctx.emailVerified) {
    return next(new AppError('EMAIL_NOT_VERIFIED', 'Verify your email address to do this.', 403));
  }
  next();
}
