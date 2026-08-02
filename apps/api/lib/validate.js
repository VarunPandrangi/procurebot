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

export function validateQuery(schema) {
  return function validateQueryMw(req, res, next) {
    const result = schema.safeParse(req.query);
    if (!result.success) {
      return next(new AppError('VALIDATION_ERROR', issuesToMessage(result.error.issues), 422));
    }
    req.query = result.data;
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
