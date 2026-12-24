import type { Redis } from 'ioredis';
import { redis } from './redis.js';

type Listener = (message: string) => void;

/**
 * Fans Redis messages out to listeners in this process. All listeners share one
 * Redis connection, and each channel is subscribed once however many listen to it.
 */
export class Subscriber {
  private connection: Redis | null = null;
  private readonly channels = new Map<string, { ready: Promise<unknown>; listeners: Set<Listener> }>();

  /** Resolves once messages are flowing. The returned function stops them. */
  async subscribe(channel: string, listener: Listener): Promise<() => void> {
    const connection = this.connect();
    let entry = this.channels.get(channel);
    if (!entry) {
      entry = { ready: connection.subscribe(channel), listeners: new Set() };
      this.channels.set(channel, entry);
    }
    const { ready, listeners } = entry;
    listeners.add(listener);

    const stop = () => {
      if (!listeners.delete(listener) || listeners.size > 0) return;
      this.channels.delete(channel);
      connection.unsubscribe(channel).catch(() => undefined);
    };
    try {
      await ready;
    } catch (err) {
      stop();
      throw err;
    }
    return stop;
  }

  async close(): Promise<void> {
    this.channels.clear();
    await this.connection?.quit().catch(() => undefined);
    this.connection = null;
  }

  private connect(): Redis {
    if (!this.connection) {
      // Subscribed connections cannot run other commands, so this one is separate.
      this.connection = redis.duplicate();
      this.connection.on('message', (channel: string, message: string) => {
        for (const listener of [...(this.channels.get(channel)?.listeners ?? [])]) listener(message);
      });
    }
    return this.connection;
  }
}
