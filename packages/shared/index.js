// packages/shared/index.js
//
// Rules enforced on both sides of the wire. Anything exported here is
// imported by apps/api and apps/web alike — keep it free of Node built-ins
// and browser globals so it stays loadable in both.

export * from './plans.js';
export * from './negotiation-defaults.js';
export * from './negotiation-policy.js';
