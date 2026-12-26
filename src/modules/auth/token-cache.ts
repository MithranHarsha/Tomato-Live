import type { AuthUser } from './types.js';

const MAX_TOKENS = 5_000;

/**
 * Tokens whose signature has already been checked. Riders send the same one every
 * few seconds, and verifying it each time would cost more than handling the request.
 * Only an exact copy of a verified token matches, and never past its expiry.
 */
const verified = new Map<string, { user: AuthUser; expiresAt: number }>();

export function findVerified(token: string, now = Date.now()): AuthUser | null {
  const entry = verified.get(token);
  if (!entry) return null;
  if (entry.expiresAt > now) return entry.user;
  verified.delete(token);
  return null;
}

/** Remembers a token that just passed verification. `exp` is its expiry in seconds. */
export function rememberVerified(token: string, user: AuthUser, exp: number): void {
  // A Map iterates in insertion order, so this drops the oldest entry.
  if (verified.size >= MAX_TOKENS) verified.delete(verified.keys().next().value!);
  verified.set(token, { user, expiresAt: exp * 1000 });
}
