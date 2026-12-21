import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';

export async function createTestApp(): Promise<FastifyInstance> {
  const app = await buildApp();
  await app.ready();
  return app;
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export interface EvalActors {
  riders: { id: string; token: string; capacity: number }[];
  restaurants: { id: string; token: string }[];
  customers: { id: string; token: string }[];
}

export async function createActors(
  app: FastifyInstance,
  counts: { riders?: number; restaurants?: number; customers?: number; rider_capacity?: number } = {},
): Promise<EvalActors> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: { riders: 0, restaurants: 0, customers: 0, near: { lat: 12.9716, lng: 77.5946 }, ...counts },
  });
  if (res.statusCode !== 200) throw new Error(`eval actors failed: ${res.statusCode} ${res.body}`);
  return res.json();
}
