import bcrypt from 'bcryptjs';
import { env } from '../../config/env.js';
import { pool, query, withTransaction, type Queryable } from '../../lib/db.js';
import { conflict, unauthorized } from '../../lib/errors.js';
import type { Role } from './types.js';

export interface NewActor {
  role: Role;
  name: string;
  email?: string;
  password?: string;
  lat?: number;
  lng?: number;
  capacity?: number;
}

export interface ActorRow {
  id: string;
  role: Role;
  name: string;
  email: string | null;
}

const BCRYPT_ROUNDS = 10;
// Compared against when the email is unknown so response timing does not reveal which emails exist.
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser', BCRYPT_ROUNDS);

/** Inserts a user plus its role profile row. Must run inside a transaction. */
export async function insertActor(client: Queryable, actor: NewActor): Promise<ActorRow & { capacity?: number }> {
  const passwordHash = actor.password ? await bcrypt.hash(actor.password, BCRYPT_ROUNDS) : null;
  const { rows } = await query<ActorRow>(
    `INSERT INTO users (role, name, email, password_hash)
     VALUES ($1, $2, $3, $4)
     RETURNING id, role, name, email`,
    [actor.role, actor.name, actor.email?.toLowerCase() ?? null, passwordHash],
    client,
  );
  const user = rows[0]!;

  switch (actor.role) {
    case 'restaurant':
      await query(`INSERT INTO restaurants (id, name, lat, lng) VALUES ($1, $2, $3, $4)`, [
        user.id,
        actor.name,
        actor.lat,
        actor.lng,
      ], client);
      return user;
    case 'rider': {
      const capacity = actor.capacity ?? 2;
      await query(
        `INSERT INTO riders (id, capacity, last_lat, last_lng) VALUES ($1, $2, $3, $4)`,
        [user.id, capacity, actor.lat ?? null, actor.lng ?? null],
        client,
      );
      return { ...user, capacity };
    }
    case 'customer':
      await query(`INSERT INTO customers (id, lat, lng) VALUES ($1, $2, $3)`, [
        user.id,
        actor.lat ?? null,
        actor.lng ?? null,
      ], client);
      return user;
    case 'admin':
      return user;
  }
}

export async function registerActor(actor: NewActor): Promise<ActorRow> {
  try {
    return await withTransaction((client) => insertActor(client, actor));
  } catch (err) {
    if ((err as { code?: string }).code === '23505') {
      throw conflict('An account with this email already exists', 'EMAIL_TAKEN');
    }
    throw err;
  }
}

export async function login(email: string, password: string): Promise<ActorRow> {
  const { rows } = await query<ActorRow & { password_hash: string | null }>(
    `SELECT id, role, name, email, password_hash FROM users WHERE email = $1`,
    [email.toLowerCase()],
  );
  const row = rows[0];
  const hash = row?.password_hash ?? DUMMY_HASH;
  const ok = await bcrypt.compare(password, hash);
  if (!row || !row.password_hash || !ok) throw unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  const { password_hash: _ignored, ...user } = row;
  return user;
}

export async function getActor(id: string): Promise<ActorRow | null> {
  const { rows } = await query<ActorRow>(`SELECT id, role, name, email FROM users WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

/** Ensures the configured admin account exists. Safe to call on every boot. */
export async function ensureAdmin(): Promise<void> {
  const hash = await bcrypt.hash(env.ADMIN_PASSWORD, BCRYPT_ROUNDS);
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash)
     VALUES ('admin', 'Administrator', $1, $2)
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = 'admin'`,
    [env.ADMIN_EMAIL.toLowerCase(), hash],
  );
}
