import { describe, expect, it } from 'vitest';
import type { Role } from '../src/modules/auth/types.js';
import {
  assertTransition,
  isTerminal,
  ORDER_STATUSES,
  type OrderStatus,
} from '../src/modules/orders/state-machine.js';

const LEGAL: Record<string, Role[]> = {
  'PLACED>ACCEPTED': ['restaurant'],
  'PLACED>CANCELLED': ['customer', 'restaurant'],
  'ACCEPTED>READY': ['restaurant'],
  'ACCEPTED>CANCELLED': ['restaurant'],
  'READY>PICKED_UP': ['rider'],
  'READY>CANCELLED': ['restaurant'],
  'PICKED_UP>DELIVERED': ['rider'],
};

function outcome(from: OrderStatus, to: OrderStatus, role: Role): string {
  try {
    assertTransition(from, to, role);
    return 'ok';
  } catch (err) {
    return (err as { code: string }).code;
  }
}

describe('order state machine', () => {
  it('decides every from/to/role combination exactly as specified', () => {
    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        const roles = LEGAL[`${from}>${to}`];
        for (const role of ['customer', 'restaurant', 'rider', 'admin'] as const) {
          const expected = !roles
            ? 'ILLEGAL_TRANSITION'
            : role === 'admin' || roles.includes(role)
              ? 'ok'
              : 'TRANSITION_NOT_ALLOWED';
          expect(outcome(from, to, role), `${role}: ${from} -> ${to}`).toBe(expected);
        }
      }
    }
  });

  it('treats only DELIVERED and CANCELLED as final', () => {
    expect(ORDER_STATUSES.filter(isTerminal)).toEqual(['DELIVERED', 'CANCELLED']);
  });
});
