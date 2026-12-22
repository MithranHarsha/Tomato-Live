import { conflict, forbidden } from '../../lib/errors.js';
import type { Role } from '../auth/types.js';

export const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/**
 * The complete set of legal transitions, and who may perform each one.
 * Anything not listed is illegal. Admins may perform any legal transition.
 *
 * Cancellation: a customer can cancel until the restaurant accepts; a restaurant
 * can cancel until the food is picked up; after pickup nobody can.
 */
const TRANSITIONS: Record<OrderStatus, Partial<Record<OrderStatus, readonly Role[]>>> = {
  PLACED: { ACCEPTED: ['restaurant'], CANCELLED: ['customer', 'restaurant'] },
  ACCEPTED: { READY: ['restaurant'], CANCELLED: ['restaurant'] },
  READY: { PICKED_UP: ['rider'], CANCELLED: ['restaurant'] },
  PICKED_UP: { DELIVERED: ['rider'] },
  DELIVERED: {},
  CANCELLED: {},
};

export function nextStatuses(from: OrderStatus): OrderStatus[] {
  return Object.keys(TRANSITIONS[from]) as OrderStatus[];
}

export function isTerminal(status: OrderStatus): boolean {
  return nextStatuses(status).length === 0;
}

/** Throws unless `role` may move an order from `from` to `to`. */
export function assertTransition(from: OrderStatus, to: OrderStatus, role: Role): void {
  const allowedRoles = TRANSITIONS[from][to];
  if (!allowedRoles) {
    const next = nextStatuses(from);
    const hint = next.length ? `allowed next: ${next.join(', ')}` : `${from} is final`;
    throw conflict(`Cannot move order from ${from} to ${to} (${hint})`, 'ILLEGAL_TRANSITION');
  }
  if (role !== 'admin' && !allowedRoles.includes(role)) {
    throw forbidden(`A ${role} cannot move an order from ${from} to ${to}`, 'TRANSITION_NOT_ALLOWED');
  }
}
