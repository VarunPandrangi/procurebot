// apps/api/lib/validate.js
//
// CLAUDE.md: "Validate every request body and socket payload with Zod at
// the boundary." One middleware factory so every route validates the
// same way and fails with the same error shape.

import { AppError } from './errors.js';

function issuesToMessage(issues) {
  return issues.map((i) => `${i.path.join('.') || '(body)'}: ${i.message}`).join('; ');
}

export function validateBody(schema) {
  return function validateBodyMw(req, res, next) {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      return next(new AppError('VALIDATION_ERROR', issuesToMessage(result.error.issues), 422));
    }
    req.body = result.data;
    next();
  };
}

// Deliberately does NOT assign `req.query = result.data`. Confirmed
// empirically before writing a route against this: Express 5 exposes
// `req.query` as a getter-only accessor on the request object, and in
// this codebase's real ESM (always strict mode), assigning it throws
// `TypeError: Cannot set property query of #<IncomingMessage> which has
// only a getter` — a 500 the first time any route used it, not a no-op.
// The validated, coerced (e.g. string -> number) result lives on
// `req.validatedQuery` instead; routes read that, never `req.query`
// directly, once this middleware is in the chain.
export function validateQuery(schema) {
  return function validateQueryMw(req, res, next) {
    const result = schema.safeParse(req.query);
    if (!result.success) {
      return next(new AppError('VALIDATION_ERROR', issuesToMessage(result.error.issues), 422));
    }
    req.validatedQuery = result.data;
    next();
  };
}

export function validateParams(schema) {
  return function validateParamsMw(req, res, next) {
    const result = schema.safeParse(req.params);
    if (!result.success) {
      return next(new AppError('VALIDATION_ERROR', issuesToMessage(result.error.issues), 422));
    }
    req.params = result.data;
    next();
  };
}
