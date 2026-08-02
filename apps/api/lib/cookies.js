// apps/api/lib/cookies.js
//
// One place for every cookie this app sets, so the flags can't drift
// between routes. CLAUDE.md: "Session cookies: httpOnly, secure,
// sameSite=lax. Never tokens in localStorage." `secure` is conditional on
// NODE_ENV rather than always true — an always-secure cookie is silently
// dropped by the browser over the plain http this app runs on in dev,
// which turns "session cookie flags" into "nothing ever logs in
// locally." The conditional is pinned by test/auth-session.test.js so it
// can't drift back to always-on or always-off by accident.

export const BUYER_SESSION_COOKIE = 'pb_session';
export const SUPPLIER_SESSION_COOKIE = 'pb_supplier_session';

// A function, not a module-load-time const: NODE_ENV never changes
// during a real process's lifetime, but a live read costs nothing and
// is what makes the conditional itself testable — flipping
// process.env.NODE_ENV per test doesn't require a module-cache reset.
function isProduction() {
  return process.env.NODE_ENV === 'production';
}

// path is deliberately '/', not scoped to '/api/buyer' or '/api/supplier'
// — the supplier cookie in particular must be sent on the socket.io
// handshake (/socket.io/...), which a narrower path would silently
// exclude. The distinct cookie names already keep the two audiences
// separate; the path doesn't need to.
export function cookieOptions(maxAgeMs) {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProduction(),
    path: '/',
    maxAge: maxAgeMs,
  };
}

export function clearedCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProduction(),
    path: '/',
  };
}
