import { buildApp } from './app.js';
import { env } from './config/env.js';
import { runMigrations } from './db/migrate.js';
import { ensureAdmin } from './modules/auth/service.js';
import { startDispatcher } from './modules/dispatch/worker.js';
import { startPresenceSweeper } from './modules/riders/presence.js';
import { closeDb } from './lib/db.js';
import { closeRedis } from './lib/redis.js';

/** Requests still running this long after a shutdown signal are cut off. */
const SHUTDOWN_GRACE_MS = 10_000;

async function main(): Promise<void> {
  await runMigrations((msg) => console.log(msg));
  await ensureAdmin();
  const app = await buildApp();
  const stopSweeper = startPresenceSweeper(app.log);
  const stopDispatcher = startDispatcher(app.log);

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'shutting down');
    // Also covers connections a browser opened in advance but never used.
    setTimeout(() => app.server.closeAllConnections(), SHUTDOWN_GRACE_MS).unref();
    await app.close();
    await Promise.allSettled([stopSweeper(), stopDispatcher()]);
    await Promise.allSettled([closeDb(), closeRedis()]);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: env.PORT, host: env.HOST });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
