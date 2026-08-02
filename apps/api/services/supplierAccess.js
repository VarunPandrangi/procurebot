// apps/api/services/supplierAccess.js
//
// The supplier access-link + 6-digit code flow
// (docs/DECISION-supplier-access.md, decision 3; see
// drizzle/0000's comment on supplier_access_tokens for the full
// invariant list this implements).
//
// The hard rule this file exists to enforce: GET is completely inert.
// getAccessPreview below performs zero writes — no column on
// supplier_access_tokens changes as a result of calling it, ever.
// Corporate mail scanners click every link in inbound email; if a bare
// lookup touched codeAttempts, firstUsedAt, or anything else, the
// scanner would lock the supplier out before a human read the message.
// The route in routes/supplier/access.js calls nothing but this function
// for GET, and test/supplier-access.test.js snapshots every mutable
// column before and after to prove it.

import { eq, and, isNull } from 'drizzle-orm';
import { withOrgContext, lookupSupplierAccessToken } from '../db/client.js';
import { supplierAccessTokens, supplierSessions, supplierContacts, negotiations, organizations } from '../db/schema.js';
import { AppError, notFound } from '../lib/errors.js';
import { issueToken, hashToken, issueNumericCode } from './auth/tokens.js';

const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes — see drizzle/0000's comment on this table
const MAX_CODE_ATTEMPTS = 5;
const CODE_LOCKOUT_MS = 15 * 60 * 1000; // time-boxed, never permanent
const MAX_RESENDS_PER_HOUR = 3;
const SUPPLIER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // "lasts the negotiation"; see reissue for early revocation

/**
 * Creates a new access token (and its initial code) for a negotiation.
 * Called when a negotiation is sent (commit 7) and by `reissueAccess`
 * below. Returns the raw token and raw code — commit 10's email service
 * is what actually delivers them; this function never logs or returns
 * them anywhere but its own return value.
 */
export async function createAccessToken(tx, { orgId, negotiationId, supplierContactId }) {
  const { raw: rawToken, hash: tokenHash } = issueToken();
  const { raw: rawCode, hash: codeHash } = issueNumericCode();
  const [row] = await tx.insert(supplierAccessTokens).values({
    orgId,
    negotiationId,
    supplierContactId,
    tokenHash,
    tokenExpiresAt: new Date(Date.now() + TOKEN_TTL_MS),
    codeHash,
    codeExpiresAt: new Date(Date.now() + CODE_TTL_MS),
  }).returning();
  return { row, rawToken, rawCode };
}

function isLive(row) {
  return row && !row.revokedAt && row.tokenExpiresAt > new Date();
}

/**
 * GET landing-page data. Reads only — see file header. Returns `null`
 * for anything that isn't a live, resolvable token; the route maps that
 * to 404, matching the invite-preview convention (routes/buyer/invites.js)
 * of not distinguishing "never existed" from "no longer valid" at this
 * layer.
 */
export async function getAccessPreview(rawToken) {
  const tokenRow = await lookupSupplierAccessToken(hashToken(rawToken));
  if (!isLive(tokenRow)) return null;

  const [details] = await withOrgContext(tokenRow.orgId, (tx) =>
    tx.select({
      orgName: organizations.name,
      itemName: negotiations.itemName,
      negotiationStatus: negotiations.status,
      supplierCompanyName: supplierContacts.companyName,
    })
      .from(negotiations)
      .innerJoin(organizations, eq(organizations.id, negotiations.orgId))
      .innerJoin(supplierContacts, eq(supplierContacts.id, negotiations.supplierContactId))
      .where(and(eq(negotiations.id, tokenRow.negotiationId), eq(negotiations.orgId, tokenRow.orgId))),
  );
  if (!details) return null;

  return {
    orgName: details.orgName,
    itemName: details.itemName,
    supplierCompanyName: details.supplierCompanyName,
    negotiationStatus: details.negotiationStatus,
    codeSubmitted: Boolean(tokenRow.codeConsumedAt),
  };
}

/**
 * `{ token, code }` -> a supplier session, or throws. Every branch runs
 * inside one `withOrgContext` transaction on the token's own org, so the
 * attempt-count / lockout / consumption logic can't race against a
 * concurrent submission for the same token.
 */
export async function submitCode({ token, code }, { ip, userAgent } = {}) {
  const tokenRow = await lookupSupplierAccessToken(hashToken(token));
  if (!isLive(tokenRow)) {
    throw new AppError('INVALID_TOKEN', 'This link is invalid or has expired.', 410);
  }

  const result = await withOrgContext(tokenRow.orgId, async (tx) => {
    const [row] = await tx.select().from(supplierAccessTokens)
      .where(and(eq(supplierAccessTokens.id, tokenRow.id), eq(supplierAccessTokens.orgId, tokenRow.orgId)));
    if (!row || row.revokedAt || row.tokenExpiresAt <= new Date()) {
      return { outcome: 'invalid' };
    }
    if (row.codeLockedUntil && row.codeLockedUntil > new Date()) {
      return { outcome: 'locked', retryAt: row.codeLockedUntil };
    }
    if (row.codeConsumedAt) {
      // Single-use: a second submission, even with the right code, is
      // "expired" from the caller's point of view — the session it would
      // have created already exists.
      return { outcome: 'expired' };
    }
    if (row.codeExpiresAt <= new Date()) {
      return { outcome: 'expired' };
    }

    const [negotiation] = await tx.select({ status: negotiations.status }).from(negotiations)
      .where(and(eq(negotiations.id, row.negotiationId), eq(negotiations.orgId, row.orgId)));
    if (!negotiation || negotiation.status === 'closed') {
      return { outcome: 'expired' };
    }

    if (hashToken(code) !== row.codeHash) {
      const attempts = row.codeAttempts + 1;
      if (attempts >= MAX_CODE_ATTEMPTS) {
        await tx.update(supplierAccessTokens).set({
          codeAttempts: 0,
          codeLockedUntil: new Date(Date.now() + CODE_LOCKOUT_MS),
        }).where(eq(supplierAccessTokens.id, row.id));
        return { outcome: 'locked', retryAt: new Date(Date.now() + CODE_LOCKOUT_MS) };
      }
      await tx.update(supplierAccessTokens).set({ codeAttempts: attempts })
        .where(eq(supplierAccessTokens.id, row.id));
      return { outcome: 'mismatch' };
    }

    const now = new Date();
    await tx.update(supplierAccessTokens).set({
      codeConsumedAt: now,
      firstUsedAt: row.firstUsedAt ?? now,
      codeAttempts: 0,
    }).where(eq(supplierAccessTokens.id, row.id));

    const { raw: rawSessionToken, hash: sessionTokenHash } = issueToken();
    await tx.insert(supplierSessions).values({
      orgId: row.orgId,
      negotiationId: row.negotiationId,
      supplierContactId: row.supplierContactId,
      accessTokenId: row.id,
      sessionTokenHash,
      expiresAt: new Date(Date.now() + SUPPLIER_SESSION_TTL_MS),
    });

    return { outcome: 'ok', rawSessionToken };
  });

  switch (result.outcome) {
    case 'ok':
      return { rawSessionToken: result.rawSessionToken };
    case 'mismatch':
      throw new AppError('CODE_INCORRECT', 'That code is incorrect.', 401);
    case 'locked':
      throw new AppError(
        'CODE_LOCKED',
        'Too many incorrect attempts. Try again later.',
        423,
        { retryAt: result.retryAt },
      );
    case 'expired':
    case 'invalid':
    default:
      throw new AppError('CODE_EXPIRED', 'This code has expired. Request a new one.', 410);
  }
}

/**
 * Re-sends the SAME code (never regenerates it — see the schema comment
 * on supplier_access_tokens) and refreshes its 10-minute window.
 * Rate-limited to 3 per rolling hour using the single resendCount/
 * lastResentAt pair the schema provides: the counter resets when the
 * most recent resend is over an hour old, which approximates a sliding
 * window with the two columns actually available rather than a full log.
 */
export async function resendCode(rawToken) {
  const tokenRow = await lookupSupplierAccessToken(hashToken(rawToken));
  if (!isLive(tokenRow)) {
    throw new AppError('INVALID_TOKEN', 'This link is invalid or has expired.', 410);
  }

  const result = await withOrgContext(tokenRow.orgId, async (tx) => {
    const [row] = await tx.select().from(supplierAccessTokens)
      .where(and(eq(supplierAccessTokens.id, tokenRow.id), eq(supplierAccessTokens.orgId, tokenRow.orgId)));
    if (!row || row.revokedAt || row.tokenExpiresAt <= new Date() || row.codeConsumedAt) {
      return { outcome: 'invalid' };
    }

    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const withinWindow = row.lastResentAt && row.lastResentAt > hourAgo;
    const effectiveCount = withinWindow ? row.resendCount : 0;
    if (effectiveCount >= MAX_RESENDS_PER_HOUR) {
      return { outcome: 'rate_limited' };
    }

    await tx.update(supplierAccessTokens).set({
      codeExpiresAt: new Date(Date.now() + CODE_TTL_MS),
      resendCount: effectiveCount + 1,
      lastResentAt: new Date(),
    }).where(eq(supplierAccessTokens.id, row.id));

    return { outcome: 'ok' };
  });

  if (result.outcome === 'invalid') {
    throw new AppError('INVALID_TOKEN', 'This link is invalid or has expired.', 410);
  }
  if (result.outcome === 'rate_limited') {
    throw new AppError('RATE_LIMITED', 'Too many code requests. Try again later.', 429);
  }
  return { status: 'ok' };
}

/**
 * Buyer-facing "reissue access" action: revokes every currently-live
 * token for the negotiation and creates a fresh one. Requires the
 * negotiation's org-scoped row up front so a stale/foreign negotiationId
 * 404s before anything is touched.
 */
export async function reissueAccess(tx, { orgId, negotiationId }) {
  const [negotiation] = await tx.select().from(negotiations)
    .where(and(eq(negotiations.id, negotiationId), eq(negotiations.orgId, orgId), isNull(negotiations.deletedAt)));
  if (!negotiation) throw notFound('Negotiation');

  await tx.update(supplierAccessTokens)
    .set({ revokedAt: new Date() })
    .where(and(
      eq(supplierAccessTokens.negotiationId, negotiationId),
      eq(supplierAccessTokens.orgId, orgId),
      isNull(supplierAccessTokens.revokedAt),
    ));

  const previousLive = await tx.select({ id: supplierAccessTokens.id }).from(supplierAccessTokens)
    .where(and(eq(supplierAccessTokens.negotiationId, negotiationId), eq(supplierAccessTokens.orgId, orgId)))
    .orderBy(supplierAccessTokens.createdAt);
  const reissuedFromId = previousLive.length > 0 ? previousLive[previousLive.length - 1].id : null;

  const { raw: rawToken, hash: tokenHash } = issueToken();
  const { raw: rawCode, hash: codeHash } = issueNumericCode();
  const [row] = await tx.insert(supplierAccessTokens).values({
    orgId,
    negotiationId,
    supplierContactId: negotiation.supplierContactId,
    tokenHash,
    tokenExpiresAt: new Date(Date.now() + TOKEN_TTL_MS),
    codeHash,
    codeExpiresAt: new Date(Date.now() + CODE_TTL_MS),
    reissuedFromId,
  }).returning();

  // Any supplier session issued under a now-revoked token is revoked
  // too — reissuing access must actually cut off the old link, not just
  // stop new code submissions against it.
  await tx.update(supplierSessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(supplierSessions.negotiationId, negotiationId), eq(supplierSessions.orgId, orgId), isNull(supplierSessions.revokedAt)));

  return { row, rawToken, rawCode };
}
