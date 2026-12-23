import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signPayload, verifySignature } from '../src/modules/payments/signature.js';

const SECRET = 'whsec_test';
const NOW = 1_800_000_000;
const BODY = '{"id":"evt_1","data":{"amount":10}}';
const check = (header: string | undefined, body = BODY, secret = SECRET) =>
  verifySignature(secret, header, Buffer.from(body), NOW);

describe('webhook signature', () => {
  it('accepts a signature computed independently from the documented formula', () => {
    const v1 = createHmac('sha256', SECRET).update(`${NOW}.${BODY}`).digest('hex');
    expect(check(`t=${NOW},v1=${v1}`)).toBe('valid');
    expect(signPayload(SECRET, BODY, NOW)).toBe(`t=${NOW},v1=${v1}`);
  });

  it('rejects a changed body, secret or timestamp', () => {
    const header = signPayload(SECRET, BODY, NOW);
    expect(check(header, BODY.replace('10', '99'))).toBe('mismatch');
    expect(check(header, `${BODY} `)).toBe('mismatch');
    expect(check(header, BODY, 'whsec_other')).toBe('mismatch');
    expect(check(header.replace(`t=${NOW}`, `t=${NOW + 1}`))).toBe('mismatch');
  });

  it('rejects genuine signatures outside the tolerance window', () => {
    expect(check(signPayload(SECRET, BODY, NOW - 300))).toBe('valid');
    expect(check(signPayload(SECRET, BODY, NOW - 301))).toBe('expired');
    expect(check(signPayload(SECRET, BODY, NOW + 301))).toBe('expired');
  });

  it('rejects missing and malformed headers', () => {
    expect(check(undefined)).toBe('missing');
    for (const bad of ['garbage', `t=${NOW}`, 'v1=abc', `t=abc,v1=${'0'.repeat(64)}`, `t=${NOW},v1=abc`]) {
      expect(check(bad), bad).toBe('malformed');
    }
  });
});
