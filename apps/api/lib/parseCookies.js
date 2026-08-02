// apps/api/lib/parseCookies.js
//
// A minimal Cookie-header parser — hand-rolled rather than importing the
// `cookie` package directly (it's only a transitive dependency of
// express/cookie-parser today; depending on it explicitly without adding
// it to package.json would work by accident of hoisting, not by design).
// Used by sockets/index.js, which has no Express `req.cookies` to read —
// socket.io's handshake exposes only the raw header string.

export function parseCookies(header) {
  const cookies = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    const value = part.slice(eq + 1).trim();
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}
