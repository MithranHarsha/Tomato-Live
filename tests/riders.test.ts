import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { redis } from '../src/lib/redis.js';
import {
  findNearestRiders,
  getLivePosition,
  OFFLINE_AFTER_MS,
  recordLocation,
} from '../src/modules/riders/location-store.js';
import { bearer, createActors, createTestApp, type EvalActors } from './helpers.js';

const CENTER = { lat: 12.9716, lng: 77.5946 };
/** A point roughly `km` kilometers north of the center. */
const north = (km: number) => ({ lat: CENTER.lat + km / 111.32, lng: CENTER.lng });

let app: FastifyInstance;
let actors: EvalActors;

beforeAll(async () => {
  app = await createTestApp();
  actors = await createActors(app, { riders: 3, customers: 1 });
});
beforeEach(async () => {
  await redis.flushdb();
});
afterAll(async () => {
  await app.close();
});

const ping = (id: string, token: string, payload: object) =>
  app.inject({ method: 'POST', url: `/api/riders/${id}/location`, headers: bearer(token), payload });

describe('POST /api/riders/:id/location', () => {
  it('records the position and brings the rider online', async () => {
    const rider = actors.riders[0]!;
    expect(await getLivePosition(rider.id)).toBeNull();
    const res = await ping(rider.id, rider.token, CENTER);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ rider_id: rider.id, online: true });

    const live = await getLivePosition(rider.id);
    expect(live!.lat).toBeCloseTo(CENTER.lat, 4);
    expect(live!.lng).toBeCloseTo(CENTER.lng, 4);
  });

  it('keeps one entry per rider however many pings arrive', async () => {
    const rider = actors.riders[0]!;
    for (let i = 0; i < 20; i++) await ping(rider.id, rider.token, north(i / 10));
    expect(await redis.zcard('riders:geo')).toBe(1);
    expect(await redis.zcard('riders:seen')).toBe(1);
    expect((await getLivePosition(rider.id))!.lat).toBeCloseTo(north(1.9).lat, 4);
  });

  it('only accepts pings from the rider themselves', async () => {
    const [a, b] = actors.riders as [EvalActors['riders'][0], EvalActors['riders'][0]];
    const admin = app.signToken({ sub: randomUUID(), role: 'admin' });
    expect((await ping(a.id, b.token, CENTER)).statusCode).toBe(403);
    expect((await ping(a.id, actors.customers[0]!.token, CENTER)).statusCode).toBe(403);
    expect((await ping(a.id, admin, CENTER)).statusCode).toBe(403);
    expect((await ping(a.id, 'bad-token', CENTER)).statusCode).toBe(401);
    expect(await redis.exists('riders:geo')).toBe(0);
  });

  it('rejects impossible coordinates', async () => {
    const rider = actors.riders[0]!;
    for (const bad of [{ lat: 91, lng: 0 }, { lat: 89, lng: 0 }, { lat: 0, lng: 181 }, { lat: '12', lng: 77 }, {}]) {
      expect((await ping(rider.id, rider.token, bad)).statusCode, JSON.stringify(bad)).toBe(400);
    }
  });
});

describe('nearest-rider search', () => {
  it('returns riders inside the radius, nearest first, up to the limit', async () => {
    await recordLocation('far', north(3));
    await recordLocation('near', north(0.5));
    await recordLocation('mid', north(1.5));
    await recordLocation('outside', north(9));

    const found = await findNearestRiders(CENTER, 5_000, 10);
    expect(found.map((r) => r.riderId)).toEqual(['near', 'mid', 'far']);
    expect(Math.abs(found[0]!.distanceM - 500)).toBeLessThan(10);
    expect((await findNearestRiders(CENTER, 5_000, 2)).map((r) => r.riderId)).toEqual(['near', 'mid']);
  });

  it('leaves out riders who have been silent for 60 seconds', async () => {
    const now = Date.now();
    await recordLocation('silent', north(0.1), now - OFFLINE_AFTER_MS);
    await recordLocation('quiet', north(1), now - OFFLINE_AFTER_MS + 1_000);
    expect((await findNearestRiders(CENTER, 5_000, 10, now)).map((r) => r.riderId)).toEqual(['quiet']);
    expect(await getLivePosition('silent', now)).toBeNull();
  });
});
