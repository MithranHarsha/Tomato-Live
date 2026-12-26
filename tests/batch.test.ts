import { describe, expect, it, vi } from 'vitest';
import { batch } from '../src/lib/batch.js';

describe('batch', () => {
  it('runs calls made together once and gives each its own result', async () => {
    const run = vi.fn(async (inputs: number[]) => inputs.map((n) => n * 10));
    const load = batch(run, 5);
    expect(await Promise.all([load(1), load(2), load(1)])).toEqual([10, 20, 10]);
    expect(run.mock.calls).toEqual([[[1, 2, 1]]]);
  });

  it('starts a new group for a call made while one is running', async () => {
    let release = () => {};
    const run = vi.fn((inputs: number[]) => new Promise<number[]>((resolve) => (release = () => resolve(inputs))));
    const load = batch(run, 1);
    const first = load(1);
    await vi.waitUntil(() => run.mock.calls.length === 1);
    const second = load(2);
    release();
    expect(await first).toBe(1);
    await vi.waitUntil(() => run.mock.calls.length === 2);
    release();
    expect(await second).toBe(2);
  });

  it('fails every call of a failed group and recovers afterwards', async () => {
    const run = vi.fn(async (inputs: number[]) => inputs).mockRejectedValueOnce(new Error('down'));
    const load = batch(run, 1);
    const results = await Promise.allSettled([load(1), load(2)]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(await load(3)).toBe(3);
  });
});
