// apps/web/src/lib/api.js
//
// The only place in the app that calls fetch. apps/web/CLAUDE.md: "All
// server calls go through src/lib/api.js. No bare fetch or axios calls
// in components."
//
// Three things about the transport that are decided here once:
//
//   - Relative paths. In dev, vite.config.js proxies /api to :5000, so
//     everything is same-origin and the httpOnly session cookies just
//     work. In production the API is served from the same origin. Either
//     way no component ever knows a hostname.
//   - credentials: 'include'. The session lives in an httpOnly cookie —
//     never a token in localStorage, which an XSS would turn into a
//     stolen account (apps/web/CLAUDE.md).
//   - No custom headers, ever. apps/api/lib/cors.js permits exactly
//     `Content-Type` in Access-Control-Allow-Headers. Adding an X-*
//     header here would fail preflight in production, where the proxy
//     isn't there to hide it.

/**
 * Every API failure arrives as this. The server's envelope is
 * `{ error: { code, message } }` with a stable machine-readable `code`
 * and a `message` that is safe to show a user (apps/api CLAUDE.md), so
 * callers branch on `code` and render `message`.
 */
export class ApiError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }

  /** The session is gone or was never there. */
  get isAuth() {
    return this.status === 401;
  }

  /**
   * Not found — which for tenant-scoped records also means "belongs to
   * another organization". The API deliberately never distinguishes the
   * two (a 403 would confirm the record exists), so neither can we.
   */
  get isNotFound() {
    return this.status === 404;
  }
}

async function request(method, path, body, { signal } = {}) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: 'include',
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' } }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    });
  } catch (err) {
    // AbortError is a caller cancelling, not a failure — let it through
    // untouched so effects can ignore it by name.
    if (err.name === 'AbortError') throw err;
    throw new ApiError('NETWORK_ERROR', 'Could not reach the server.', 0);
  }

  if (res.status === 204) return null;

  const text = await res.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      // A non-JSON body from a JSON API means something in front of it
      // answered — a proxy, a load balancer, an HTML error page.
      throw new ApiError('BAD_RESPONSE', 'The server returned an unreadable response.', res.status);
    }
  }

  if (!res.ok) {
    const code = payload?.error?.code || 'UNKNOWN_ERROR';
    const message = payload?.error?.message || 'Something went wrong.';
    throw new ApiError(code, message, res.status);
  }

  return payload;
}

const get = (path, opts) => request('GET', path, undefined, opts);
const post = (path, body, opts) => request('POST', path, body ?? {}, opts);
const patch = (path, body, opts) => request('PATCH', path, body, opts);
const put = (path, body, opts) => request('PUT', path, body, opts);
const del = (path, opts) => request('DELETE', path, undefined, opts);

function query(params) {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params ?? {})) {
    if (v !== undefined && v !== null && v !== '') search.set(k, v);
  }
  const s = search.toString();
  return s ? `?${s}` : '';
}

export const auth = {
  me: (opts) => get('/auth/me', opts),
  signup: (body) => post('/auth/signup', body),
  login: (body) => post('/auth/login', body),
  logout: () => post('/auth/logout'),
  requestMagicLink: (email) => post('/auth/magic/request', { email }),
  consumeMagicLink: (body) => post('/auth/magic/consume', body),
  resendVerification: () => post('/auth/verify-email/resend'),
  confirmVerification: (token) => post('/auth/verify-email/confirm', { token }),
};

export const org = {
  get: (opts) => get('/org', opts),
  members: (opts) => get('/org/members', opts),
  updateMemberRole: (membershipId, role) => patch(`/org/members/${membershipId}`, { role }),
  removeMember: (membershipId) => del(`/org/members/${membershipId}`),
  llm: (opts) => get('/org/llm', opts),
};

export const invites = {
  list: (opts) => get('/org/invites', opts),
  create: (body) => post('/org/invites', body),
  revoke: (inviteId) => del(`/org/invites/${inviteId}`),
  // Public — the token in the URL is the credential, no session needed.
  preview: (token, opts) => get(`/invites/${encodeURIComponent(token)}`, opts),
  accept: (token, body) => post(`/invites/${encodeURIComponent(token)}/accept`, body),
};

export const negotiations = {
  list: (params, opts) => get(`/negotiations${query(params)}`, opts),
  get: (id, opts) => get(`/negotiations/${id}`, opts),
  state: (id, opts) => get(`/negotiations/${id}/state`, opts),
  transcript: (id, opts) => get(`/negotiations/${id}/transcript`, opts),
  create: (body) => post('/negotiations', body),
  update: (id, body) => patch(`/negotiations/${id}`, body),
  remove: (id) => del(`/negotiations/${id}`),
  send: (id) => post(`/negotiations/${id}/send`),
  close: (id, outcomeReason) => post(`/negotiations/${id}/close`, { outcomeReason }),
  resume: (id) => post(`/negotiations/${id}/resume`),
  reissueAccess: (id) => post(`/negotiations/${id}/reissue-access`),
};

export const issues = {
  list: (negotiationId, opts) => get(`/negotiations/${negotiationId}/issues`, opts),
  create: (negotiationId, body) => post(`/negotiations/${negotiationId}/issues`, body),
  update: (negotiationId, issueId, body) => patch(`/negotiations/${negotiationId}/issues/${issueId}`, body),
  remove: (negotiationId, issueId) => del(`/negotiations/${negotiationId}/issues/${issueId}`),
};

export const messages = {
  list: (negotiationId, params, opts) => get(`/negotiations/${negotiationId}/messages${query(params)}`, opts),
  create: (negotiationId, content) => post(`/negotiations/${negotiationId}/messages`, { content }),
};

export const supplier = {
  // Inert by contract — corporate mail scanners click every link, so a
  // GET here consumes nothing. See apps/api/services/supplierAccess.js.
  preview: (token, opts) => get(`/supplier/access/${encodeURIComponent(token)}`, opts),
  submitCode: (token, code) => post(`/supplier/access/${encodeURIComponent(token)}/code`, { code }),
  resendCode: (token) => post(`/supplier/access/${encodeURIComponent(token)}/resend`),
  // Session-scoped: no negotiation id in any of these, because the
  // supplier session cookie resolves it server-side. There is
  // structurally nowhere for a supplier to name someone else's
  // negotiation.
  negotiation: (opts) => get('/supplier/negotiation', opts),
  messages: (params, opts) => get(`/supplier/negotiation/messages${query(params)}`, opts),
  sendMessage: (content) => post('/supplier/negotiation/messages', { content }),
};

export { put, request };
