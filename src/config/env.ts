import { z } from 'zod';
import { TIVE_KEY_LABEL } from '../auth/api-key.js';

type Env = Record<string, string | undefined>;

export class ConfigError extends Error {
  constructor(readonly variables: string[]) {
    super(`Invalid or missing environment variables: ${variables.join(', ')}`);
    this.name = 'ConfigError';
  }
}

const nonBlank = z.string().refine((value) => value.trim() !== '');

const integer = (min: number, max = Number.MAX_SAFE_INTEGER) =>
  z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().min(min).max(max));

const port = integer(1, 65535);

const flag = z
  .enum(['true', 'false'])
  .optional()
  .transform((value) => value === 'true');

const trustProxy = z
  .string()
  .optional()
  .transform((raw, ctx): boolean | number | string[] => {
    const value = raw?.trim() ?? '';
    if (value === '' || value === 'false') return false;
    if (value === 'true') return true;
    if (/^\d+$/.test(value)) return Number(value);
    const entries = value.split(',').map((entry) => entry.trim());
    if (entries.some((entry) => entry === '')) {
      ctx.addIssue({ code: 'custom', message: 'empty entry' });
      return z.NEVER;
    }
    return entries;
  });

const valkeyUrl = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return (url.protocol === 'redis:' || url.protocol === 'rediss:') && !url.password;
  } catch {
    return false;
  }
});

const baseShape = {
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
};

const optionalSecret = z
  .string()
  .optional()
  .refine((value) => value === undefined || value.trim() !== '');

const API_KEY_LABEL = /^[a-z0-9][a-z0-9_-]{0,31}$/;

// label=key pairs, comma-separated; each extra key gets its own rate-limit bucket and is named in the logs.
const additionalApiKeys = z
  .string()
  .optional()
  .transform((raw, ctx): { label: string; key: string }[] => {
    if (raw === undefined || raw.trim() === '') return [];
    const entries = raw.split(',').map((entry) => {
      const separator = entry.indexOf('=');
      if (separator === -1) return { label: '', key: '' };
      return { label: entry.slice(0, separator).trim(), key: entry.slice(separator + 1).trim() };
    });
    const labels = new Set(entries.map((entry) => entry.label));
    if (
      labels.size !== entries.length ||
      labels.has(TIVE_KEY_LABEL) ||
      entries.some((entry) => !API_KEY_LABEL.test(entry.label) || entry.key === '')
    ) {
      ctx.addIssue({ code: 'custom', message: 'expected unique label=key pairs' });
      return z.NEVER;
    }
    return entries;
  });

const valkeyShape = {
  VALKEY_URL: valkeyUrl,
  VALKEY_PASSWORD: optionalSecret,
  VALKEY_CONNECT_TIMEOUT_MS: integer(1),
};

const postgresShape = {
  POSTGRES_HOST: nonBlank,
  POSTGRES_PORT: port,
  POSTGRES_USER: nonBlank,
  POSTGRES_PASSWORD: nonBlank,
  POSTGRES_DB: nonBlank,
  POSTGRES_SSL: flag,
};

function parse<Shape extends z.ZodRawShape>(shape: Shape, env: Env): Readonly<z.output<z.ZodObject<Shape>>> {
  const result = z.object(shape).safeParse(env);
  if (!result.success) {
    const names = [...new Set(result.error.issues.map((issue) => String(issue.path[0])))];
    throw new ConfigError(names);
  }
  return Object.freeze(result.data);
}

export function loadApiConfig(env: Env = process.env) {
  const queueUiCredential = env.QUEUE_UI_ENABLED === 'true' ? nonBlank : z.string().optional();
  const workerConcurrency = env.WORKER_IN_PROCESS === 'true' ? integer(1) : integer(1).optional();
  const config = parse(
    {
      ...baseShape,
      ...valkeyShape,
      ...postgresShape,
      DATABASE_POOL_MAX: integer(1),
      HOST: nonBlank,
      PORT: port,
      TRUST_PROXY: trustProxy,
      TIVE_API_KEY: nonBlank,
      ADDITIONAL_API_KEYS: additionalApiKeys,
      VALKEY_COMMAND_TIMEOUT_MS: integer(1),
      RATE_LIMIT_MAX: integer(1),
      RATE_LIMIT_WINDOW_MS: integer(1),
      JOB_ATTEMPTS: integer(1),
      JOB_BACKOFF_MS: integer(1),
      QUEUE_UI_ENABLED: flag,
      QUEUE_UI_USER: queueUiCredential,
      QUEUE_UI_PASSWORD: queueUiCredential,
      QUEUE_UI_READ_ONLY: flag,
      WORKER_IN_PROCESS: flag,
      WORKER_CONCURRENCY: workerConcurrency,
      MIGRATE_ON_START: flag,
      DOCS_ENABLED: z
        .enum(['true', 'false'])
        .optional()
        .transform((value) => value !== 'false'),
    },
    env,
  );
  if (config.ADDITIONAL_API_KEYS.some(({ key }) => key === config.TIVE_API_KEY)) {
    throw new ConfigError(['ADDITIONAL_API_KEYS']);
  }
  return config;
}

export function apiKeysOf(config: Pick<ApiConfig, 'TIVE_API_KEY' | 'ADDITIONAL_API_KEYS'>) {
  return [{ label: TIVE_KEY_LABEL, key: config.TIVE_API_KEY }, ...config.ADDITIONAL_API_KEYS];
}

export function loadWorkerConfig(env: Env = process.env) {
  return parse(
    {
      ...baseShape,
      ...valkeyShape,
      ...postgresShape,
      DATABASE_POOL_MAX: integer(1),
      WORKER_CONCURRENCY: integer(1),
    },
    env,
  );
}

export function loadMigrateConfig(env: Env = process.env) {
  return parse({ ...baseShape, ...postgresShape }, env);
}

export type ApiConfig = ReturnType<typeof loadApiConfig>;
export type WorkerConfig = ReturnType<typeof loadWorkerConfig>;
export type MigrateConfig = ReturnType<typeof loadMigrateConfig>;
export type ValkeyConfig = Pick<ApiConfig, keyof typeof valkeyShape> & { VALKEY_COMMAND_TIMEOUT_MS?: number };
export type PostgresConfig = Pick<WorkerConfig, keyof typeof postgresShape>;
