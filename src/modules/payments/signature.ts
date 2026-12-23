import { createHmac, timingSafeEqual } from 'node:crypto';

/** Signatures older (or further in the future) than this are refused, which limits replay of captured requests. */
export const SIGNATURE_TOLERANCE_S = 300;

export type SignatureCheck = 'valid' | 'missing' | 'malformed' | 'mismatch' | 'expired';

const nowSeconds = () => Math.floor(Date.now() / 1000);

const digest = (secret: string, timestamp: string, rawBody: Buffer): Buffer =>
  createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();

/** Builds the X-Signature header the payment provider sends: t=<unix seconds>,v1=<hex hmac>. */
export function signPayload(secret: string, rawBody: string, timestamp = nowSeconds()): string {
  return `t=${timestamp},v1=${digest(secret, String(timestamp), Buffer.from(rawBody)).toString('hex')}`;
}

/**
 * Verifies the header against the exact bytes received. The body must not be
 * parsed and re-serialized first, since that can change it.
 */
export function verifySignature(
  secret: string,
  header: string | undefined,
  rawBody: Buffer,
  now = nowSeconds(),
): SignatureCheck {
  if (!header) return 'missing';
  const match = /^\s*t=(\d{1,12})\s*,\s*v1=([0-9a-f]{64})\s*$/i.exec(header);
  if (!match) return 'malformed';
  const [, timestamp, signature] = match as unknown as [string, string, string];

  // Constant-time comparison: timing must not reveal how much of a guess was right.
  if (!timingSafeEqual(digest(secret, timestamp, rawBody), Buffer.from(signature, 'hex'))) return 'mismatch';
  if (Math.abs(now - Number(timestamp)) > SIGNATURE_TOLERANCE_S) return 'expired';
  return 'valid';
}
