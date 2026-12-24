import { afterAll, describe, expect, it, vi } from 'vitest';
import { Subscriber } from '../src/lib/pubsub.js';
import { redis } from '../src/lib/redis.js';

const subscriber = new Subscriber();
afterAll(() => subscriber.close());

const subscriptions = async (channel: string) => Number((await redis.pubsub('NUMSUB', channel))[1]);

describe('subscriber', () => {
  it('shares one Redis subscription between listeners and drops it with the last one', async () => {
    const [a, b] = [vi.fn(), vi.fn()];
    const [stopA, stopB] = await Promise.all([subscriber.subscribe('t:1', a), subscriber.subscribe('t:1', b)]);
    expect(await subscriptions('t:1')).toBe(1);

    await redis.publish('t:1', 'one');
    await vi.waitFor(() => expect(b).toHaveBeenCalledWith('one'));
    expect(a).toHaveBeenCalledWith('one');

    stopA();
    stopA(); // stopping twice must not affect the other listener
    await redis.publish('t:1', 'two');
    await vi.waitFor(() => expect(b).toHaveBeenCalledWith('two'));
    expect(a).toHaveBeenCalledTimes(1);

    stopB();
    await vi.waitFor(async () => expect(await subscriptions('t:1')).toBe(0));
  });

  it('survives leaving and rejoining a channel straight away', async () => {
    const stop = await subscriber.subscribe('t:2', () => undefined);
    stop();
    const listener = vi.fn();
    await subscriber.subscribe('t:2', listener);
    await redis.publish('t:2', 'hello');
    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith('hello'));
  });
});
