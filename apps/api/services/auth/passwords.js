// apps/api/services/auth/passwords.js
//
// Argon2id via @node-rs/argon2 — prebuilt N-API binaries, chosen over the
// classic `argon2` package specifically because that one compiles through
// node-gyp on install, which is painful on Windows (see the deps commit).
//
// Confirmed empirically before writing this file (not assumed): this
// package's verify(hash, password) takes the hash FIRST — reversed, it
// fails in a way that looks exactly like "wrong password", which is the
// worst possible bug to ship silently in a login path.

import { hash as argon2Hash, verify as argon2Verify } from '@node-rs/argon2';

// Explicit costs rather than the library's defaults, so a future
// @node-rs/argon2 upgrade changing its defaults can't silently change
// this app's security/performance tradeoff. 19 MiB / 2 passes / 1 lane is
// the OWASP-recommended Argon2id floor for an interactive login path.
const ARGON2_OPTIONS = {
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
};

export async function hashPassword(password) {
  return argon2Hash(password, ARGON2_OPTIONS);
}

export async function verifyPassword(hash, password) {
  return argon2Verify(hash, password);
}

// Login must take the same amount of time whether the email doesn't
// exist, the account has no password (magic-link-only or imported), or
// the password is simply wrong — otherwise "how long did this take"
// becomes an account-enumeration oracle. Computed once at module load
// (a real argon2id hash, same cost as every real one) so the miss path
// always has something to verify against.
export const DUMMY_PASSWORD_HASH = await hashPassword('procurebot-timing-safe-dummy-password');
