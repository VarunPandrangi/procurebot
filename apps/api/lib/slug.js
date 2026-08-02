// apps/api/lib/slug.js
//
// organizations.slug is globally unique (organizations_slug_key). Two
// customers both named "Thermopads" is not a hypothetical — it's the
// literal example in CLAUDE.md's own product description. Every slug
// gets a random suffix so a name collision never becomes a signup 500;
// the slug is an internal identifier, not something a buyer reads or
// chooses. Same shape as scripts/import-legacy-sqlite.js's local
// slugify(), pulled out here so the auth flow doesn't duplicate it.

import { randomUUID } from 'node:crypto';

export function slugify(name) {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `${base || 'org'}-${randomUUID().slice(0, 8)}`;
}
