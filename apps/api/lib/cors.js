// apps/api/lib/cors.js
//
// A minimal, explicit-origin CORS middleware — hand-rolled rather than
// adding the `cors` package, since credentialed cross-origin requests
// need exactly one thing done correctly (echo back a single allow-listed
// origin, never `*`, whenever credentials are involved) and that's a
// dozen lines, not a dependency.

const WEB_ORIGIN = process.env.WEB_ORIGIN || 'http://localhost:5173';

export function corsMiddleware(req, res, next) {
  const origin = req.headers.origin;
  if (origin === WEB_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    return res.sendStatus(204);
  }
  next();
}
