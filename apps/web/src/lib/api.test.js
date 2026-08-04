// apps/web/src/lib/api.test.js
//
// The transport contract. What matters here is that the API's
// `{ error: { code, message } }` envelope becomes a typed ApiError every
// caller can branch on, and that the request itself carries the session
// cookie and no header the server's CORS would reject.

import {
  describe, test, expect, vi, beforeEach, afterEach,
} from 'vitest';
import { ApiError, auth, negotiations, supplier } from './api.js';

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  };
}

beforeEach(() => {
  global.fetch = vi.fn();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('request shape', () => {
  test('sends the session cookie and no custom headers', async () => {
    // apps/api/lib/cors.js allows exactly Content-Type in
    // Access-Control-Allow-Headers. An X-* header here would fail
    // preflight in production, where the dev proxy is not hiding it.
    global.fetch.mockResolvedValue(jsonResponse(200, { userId: 'u1' }));
    await auth.me();

    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe('/api/auth/me');
    expect(init.credentials).toBe('include');
    expect(init.headers).toBeUndefined(); // no body, so no Content-Type
  });

  test('a request with a body sets Content-Type and nothing else', async () => {
    global.fetch.mockResolvedValue(jsonResponse(201, { id: 'n1' }));
    await negotiations.create({ name: 'X' });

    const [, init] = global.fetch.mock.calls[0];
    expect(Object.keys(init.headers)).toEqual(['Content-Type']);
    expect(JSON.parse(init.body)).toEqual({ name: 'X' });
  });

  test('paths are relative, so no hostname is baked into the client', async () => {
    global.fetch.mockResolvedValue(jsonResponse(200, {}));
    await negotiations.state('abc');
    expect(global.fetch.mock.calls[0][0]).toBe('/api/negotiations/abc/state');
  });

  test('query params are dropped when empty rather than sent blank', async () => {
    global.fetch.mockResolvedValue(jsonResponse(200, { negotiations: [] }));
    await negotiations.list({ status: '', limit: 50 });
    expect(global.fetch.mock.calls[0][0]).toBe('/api/negotiations?limit=50');
  });

  test('supplier tokens are URL-encoded', async () => {
    global.fetch.mockResolvedValue(jsonResponse(200, {}));
    await supplier.preview('a/b+c');
    expect(global.fetch.mock.calls[0][0]).toBe('/api/supplier/access/a%2Fb%2Bc');
  });
});

describe('error mapping', () => {
  test('unpacks the API envelope into a typed ApiError', async () => {
    global.fetch.mockResolvedValue(jsonResponse(409, {
      error: { code: 'SEAT_LIMIT_REACHED', message: 'Your Free plan is limited to 2 seats.' },
    }));

    await expect(auth.me()).rejects.toThrowError(ApiError);
    try {
      await auth.me();
    } catch (err) {
      expect(err.code).toBe('SEAT_LIMIT_REACHED');
      // The server's message is written to be safe to show a user.
      expect(err.message).toBe('Your Free plan is limited to 2 seats.');
      expect(err.status).toBe(409);
    }
  });

  test('isAuth marks 401 so callers can redirect instead of showing an error', async () => {
    global.fetch.mockResolvedValue(jsonResponse(401, {
      error: { code: 'UNAUTHENTICATED', message: 'Sign in to continue.' },
    }));
    try {
      await auth.me();
    } catch (err) {
      expect(err.isAuth).toBe(true);
      expect(err.isNotFound).toBe(false);
    }
  });

  test('isNotFound marks 404 — which for tenant records also means another org', async () => {
    global.fetch.mockResolvedValue(jsonResponse(404, {
      error: { code: 'NOT_FOUND', message: 'Negotiation not found.' },
    }));
    try {
      await negotiations.get('someone-elses-id');
    } catch (err) {
      expect(err.isNotFound).toBe(true);
    }
  });

  test('a network failure becomes NETWORK_ERROR, not an unhandled rejection', async () => {
    global.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    try {
      await auth.me();
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect(err.code).toBe('NETWORK_ERROR');
      expect(err.status).toBe(0);
    }
  });

  test('an HTML error page from a proxy is reported as unreadable, not parsed as data', async () => {
    global.fetch.mockResolvedValue({
      ok: false,
      status: 502,
      text: async () => '<html><body>Bad Gateway</body></html>',
    });
    try {
      await auth.me();
    } catch (err) {
      expect(err.code).toBe('BAD_RESPONSE');
      expect(err.status).toBe(502);
    }
  });

  test('an abort passes through untouched so effects can ignore it by name', async () => {
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    global.fetch.mockRejectedValue(abortError);

    await expect(auth.me()).rejects.toThrowError(/aborted/);
    try {
      await auth.me();
    } catch (err) {
      expect(err).not.toBeInstanceOf(ApiError);
      expect(err.name).toBe('AbortError');
    }
  });

  test('a body-less error still yields a usable code and message', async () => {
    global.fetch.mockResolvedValue(jsonResponse(500, undefined));
    try {
      await auth.me();
    } catch (err) {
      expect(err.code).toBe('UNKNOWN_ERROR');
      expect(err.message).toBeTruthy();
    }
  });
});

describe('success handling', () => {
  test('204 becomes null rather than a parse error', async () => {
    global.fetch.mockResolvedValue({ ok: true, status: 204, text: async () => '' });
    await expect(negotiations.remove('n1')).resolves.toBeNull();
  });

  test('returns the parsed payload', async () => {
    global.fetch.mockResolvedValue(jsonResponse(200, { negotiations: [{ id: 'n1' }], total: 1 }));
    const result = await negotiations.list();
    expect(result.total).toBe(1);
    expect(result.negotiations[0].id).toBe('n1');
  });
});
