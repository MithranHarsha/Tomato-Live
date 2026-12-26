import 'dotenv/config';
import { z } from 'zod';

const bool = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === 'boolean' ? v : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())));

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z.string().url().default('postgres://postgres:postgres@localhost:5432/tomato_live'),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(20),
  REDIS_URL: z.string().default('redis://localhost:6379'),

  JWT_SECRET: z.string().min(16).default('dev-only-secret-change-me-please'),
  JWT_EXPIRES_IN: z.string().default('24h'),
  ADMIN_EMAIL: z.string().email().default('admin@tomato.local'),
  ADMIN_PASSWORD: z.string().min(6).default('admin123'),

  PAYMENT_WEBHOOK_SECRET: z.string().default('whsec_aiopen_r2_test'),
  DISPATCH_RADIUS_M: z.coerce.number().positive().default(5_000),

  /** Without a key, support questions are answered from templates instead of the model. */
  GEMINI_API_KEY: z.string().trim().default(''),
  GEMINI_MODEL: z.string().trim().min(1).default('gemini-3.5-flash-lite'),
  GEMINI_BACKUP_MODEL: z.string().trim().default('gemini-3.1-flash-lite'),

  /** Requests per minute for each signed-in user. High enough for a restaurant's rush hour. */
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(1_200),
  /** Support questions per minute for each user. Every question can cost a model call. */
  SUPPORT_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(30),

  EVAL_HOOKS_ENABLED: bool.default(false),
});

export type Env = z.infer<typeof EnvSchema>;

function loadEnv(): Env {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  if (parsed.data.NODE_ENV === 'production' && parsed.data.JWT_SECRET.startsWith('dev-only')) {
    throw new Error('JWT_SECRET must be set in production');
  }
  return parsed.data;
}

export const env = loadEnv();
