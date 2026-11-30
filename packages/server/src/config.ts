import { createHash, timingSafeEqual } from 'node:crypto';
import path from 'node:path';

export interface ServerConfig {
  host: string;
  port: number;
  adminApiKey: string;
  commandTimeoutMs: number;
  wsAuthTimeoutMs: number;
  zombieSweepIntervalMs: number;
  zombieStaleMs: number;
  shutdownDrainTimeoutMs: number;
  startupGraceMs: number;
  dataDir: string;
  dbPath: string;
  logLevel: string;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : fallback;
}

export function loadConfig(
  overrides: Partial<ServerConfig> = {},
  env: NodeJS.ProcessEnv = process.env,
): ServerConfig {
  const commandTimeoutRaw = env.COMMAND_TIMEOUT_MS ?? env.RPC_TIMEOUT_MS;
  const dataDir =
    overrides.dataDir ??
    (env.DATA_DIR?.trim()
      ? path.resolve(env.DATA_DIR.trim())
      : path.resolve(process.cwd(), 'data'));

  const defaultDbPath =
    env.DB_PATH?.trim() === ':memory:'
      ? ':memory:'
      : env.DB_PATH?.trim()
        ? path.resolve(env.DB_PATH.trim())
        : path.join(dataDir, 'hub.db');

  const base: ServerConfig = {
    host: env.HOST?.trim() || '0.0.0.0',
    port: parsePort(env.PORT, 3000),
    adminApiKey: env.ADMIN_API_KEY?.trim() || '',
    commandTimeoutMs: parsePositiveInt(commandTimeoutRaw, 30_000),
    wsAuthTimeoutMs: parsePositiveInt(env.WS_AUTH_TIMEOUT_MS, 5_000),
    zombieSweepIntervalMs: parsePositiveInt(env.ZOMBIE_SWEEP_INTERVAL_MS, 30_000),
    zombieStaleMs: parsePositiveInt(env.ZOMBIE_STALE_MS, 45_000),
    shutdownDrainTimeoutMs: parsePositiveInt(env.SHUTDOWN_DRAIN_TIMEOUT_MS, 15_000),
    startupGraceMs: parseNonNegativeInt(env.STARTUP_GRACE_MS, 30_000),
    dataDir,
    dbPath: defaultDbPath,
    logLevel: env.LOG_LEVEL?.trim() || 'info',
  };

  return {
    ...base,
    ...overrides,
  };
}

export function validateRequiredSecrets(config: ServerConfig): void {
  if (!config.adminApiKey) {
    throw new Error(
      'Missing required environment variable: ADMIN_API_KEY. Configure it in .env or process environment.',
    );
  }
}

export function timingSafeTokenEqual(provided: string | undefined, expected: string): boolean {
  if (!provided || !expected) {
    return false;
  }
  const providedDigest = createHash('sha256').update(provided).digest();
  const expectedDigest = createHash('sha256').update(expected).digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

export function extractBearerToken(
  authorizationHeader: string | string[] | undefined,
): string | undefined {
  const value = Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader;
  if (!value) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(value.trim());
  return match?.[1]?.trim() || undefined;
}
