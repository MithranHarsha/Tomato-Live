import { describe, expect, it } from 'vitest';
import { estimateSeconds, type EtaInput } from '../src/modules/tracking/eta.js';
import { CENTER, north } from './helpers.js';

const NOW = Date.parse('2026-01-01T12:00:00Z');
const minutesAgo = (m: number) => new Date(NOW - m * 60_000);

const eta = (input: Partial<EtaInput>) =>
  estimateSeconds(
    { status: 'PICKED_UP', acceptedAt: minutesAgo(20), restaurant: CENTER, dropoff: north(2), rider: null, ...input },
    NOW,
  );

describe('delivery estimate', () => {
  it('is about 8 minutes for a 2 km ride and reaches zero at the door', () => {
    expect(eta({ rider: CENTER })! / 60).toBeCloseTo(7.8, 1);
    expect(eta({ rider: north(2) })).toBe(0);
  });

  it('falls as the rider gets closer', () => {
    const along = [0, 0.5, 1, 1.5, 2].map((km) => eta({ rider: north(km) })!);
    expect(along).toEqual([...along].sort((a, b) => b - a));
    expect(new Set(along).size).toBe(along.length);
  });

  it('counts the trip to the restaurant before pickup', () => {
    const near = eta({ status: 'READY', rider: north(0.1) })!;
    const far = eta({ status: 'READY', rider: north(3) })!;
    expect(far).toBeGreaterThan(near);
    expect(near).toBeGreaterThan(eta({ rider: CENTER })!);
  });

  it('counts down while cooking but never promises food that is not ready', () => {
    const at = (m: number) => eta({ status: 'ACCEPTED', acceptedAt: minutesAgo(m) })!;
    expect(at(0) - at(5)).toBe(300);
    expect(at(60)).toBe(at(30));
    expect(at(60)).toBeGreaterThan(eta({ status: 'READY' })!);
  });

  it('has no estimate before acceptance or once the order is finished', () => {
    for (const status of ['PLACED', 'DELIVERED', 'CANCELLED'] as const) expect(eta({ status })).toBeNull();
  });
});
