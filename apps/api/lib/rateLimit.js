// apps/api/lib/rateLimit.js
//
// A fixed-window limiter, in-memory, keyed by caller-supplied string
// (normally `${ip}:${route}` or `${ip}:${email}`). Deliberately NOT the
// mechanism protecting anything that matters for tenant isolation or
// financial exposure — those limits (supplier code attempts, resend
// counts) are columns on supplier_access_tokens, enforced in the
// database, and survive a restart. This is a cheap backstop against
// login/magic-link/verification-resend brute forcing from a single
// process.
//
// Explicitly per-process: a second API instance has its own counters.
// Fine for one dev/staging instance; needs Redis (or the database, same
// as the supplier-side limits) before this app runs behind more than one
// process. Said here once, deliberately, rather than left implicit.

const buckets = new Map();

/**
 * Returns `true` if `key` has made fewer than `limit` calls in the
 * current `windowMs` window, and records this call either way. Stale
 * buckets are swept lazily on access rather than with a timer — nothing
 * in this file needs to run when the process is otherwise idle.
 */
export function checkRateLimit(key, { limit, windowMs }) {
  const now = Date.now();
  const bucket = buckets.get(key);
  if (!bucket || now - bucket.windowStart >= windowMs) {
    buckets.set(key, { windowStart: now, count: 1 });
    return true;
  }
  bucket.count += 1;
  return bucket.count <= limit;
}

export function rateLimitMiddleware({ limit, windowMs, keyFn }) {
  return function rateLimitMw(req, res, next) {
    const key = keyFn(req);
    if (!checkRateLimit(key, { limit, windowMs })) {
      return res.status(429).json({
        error: { code: 'RATE_LIMITED', message: 'Too many attempts. Try again shortly.' },
      });
    }
    next();
  };
}
