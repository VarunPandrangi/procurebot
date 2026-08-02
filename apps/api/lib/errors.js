// apps/api/lib/errors.js
//
// CLAUDE.md: "Errors return { error: { code, message } } — code is stable
// and machine-readable, message is safe to show a user." AppError is the
// one type every route and service throws; the terminal error middleware
// in app.js is the one place that turns it into a response.

export class AppError extends Error {
  constructor(code, message, status = 400, details) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }

  toJSON() {
    return { error: { code: this.code, message: this.message } };
  }
}

// .claude/rules/tenant-isolation.md: "A negotiation in another org returns
// 404, never 403." Same rule for a record in your own org that doesn't
// exist. One helper so every route spells the same code and message.
export function notFound(resource = 'Resource') {
  return new AppError('NOT_FOUND', `${resource} not found.`, 404);
}

export function unauthenticated(message = 'Sign in required.') {
  return new AppError('UNAUTHENTICATED', message, 401);
}

export function forbidden(message = 'Not permitted.') {
  return new AppError('FORBIDDEN', message, 403);
}

// Express 5 auto-forwards a rejected async handler's error to this
// middleware — no asyncHandler wrapper needed anywhere in this codebase.
// Must keep all four parameters; Express identifies error middleware by
// arity, not by position.
export function errorMiddleware(err, req, res, _next) {
  if (err instanceof AppError) {
    if (err.status >= 500) {
      // eslint-disable-next-line no-console
      console.error(`[${err.code}]`, err.message);
    }
    return res.status(err.status).json(err.toJSON());
  }

  // A Postgres unique-violation or check-violation that reached here
  // unhandled is a bug in the route/service that should have caught it,
  // not a 500 with a raw constraint name leaked to the client. Log the
  // detail server-side; never negotiation content — see CLAUDE.md.
  // eslint-disable-next-line no-console
  console.error('Unhandled error:', err);
  return res.status(500).json({
    error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' },
  });
}
