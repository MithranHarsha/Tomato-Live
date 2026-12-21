import { afterAll, beforeAll } from 'vitest';
import { runMigrations } from '../src/db/migrate.js';
import { closeDb, pool } from '../src/lib/db.js';
import { closeRedis, redis } from '../src/lib/redis.js';

beforeAll(async () => {
  await runMigrations(() => undefined);
  await pool.query('TRUNCATE users CASCADE');
  await redis.flushdb();
});

afterAll(async () => {
  await closeDb();
  await closeRedis();
});
