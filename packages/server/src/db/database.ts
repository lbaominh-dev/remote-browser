import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface HubDatabase {
  readonly dbPath: string;
  readonly sqlite: DatabaseSync;
  close: () => void;
  isClosed: () => boolean;
}

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'flagged', 'revoked')),
  max_actions_per_hour INTEGER NOT NULL DEFAULT 5,
  meta TEXT NOT NULL DEFAULT '{}',
  last_seen_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_devices_status ON devices(status);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  device_id TEXT,
  workflow TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed')),
  stage TEXT CHECK (stage IS NULL OR stage IN ('warmup', 'searching', 'submitting')),
  error_reason TEXT,
  scheduled_at INTEGER,
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_jobs_status_scheduled ON jobs(status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_jobs_device_id ON jobs(device_id);

CREATE TABLE IF NOT EXISTS post_templates (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS interaction_logs (
  dedupe_key TEXT PRIMARY KEY,
  job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id),
  device_id TEXT NOT NULL,
  target_url TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'submitting', 'confirmed', 'uncertain')),
  submitted_at INTEGER,
  result_url TEXT
);

CREATE INDEX IF NOT EXISTS idx_interactions_device_submitted ON interaction_logs(device_id, submitted_at);

CREATE TABLE IF NOT EXISTS workflow_definitions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  steps TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS activity_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  level TEXT NOT NULL DEFAULT 'info' CHECK (level IN ('info', 'warn', 'error')),
  category TEXT NOT NULL,
  device_id TEXT,
  action TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error', 'halted')),
  duration_ms INTEGER,
  summary TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_activity_logs_ts ON activity_logs(ts DESC);
CREATE INDEX IF NOT EXISTS idx_activity_logs_device_ts ON activity_logs(device_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_activity_logs_category_ts ON activity_logs(category, ts DESC);
`;

export function openHubDatabase(dbPath: string): HubDatabase {
  if (dbPath !== ':memory:') {
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const sqlite = new DatabaseSync(dbPath);
  try {
    sqlite.exec(SCHEMA_SQL);
    sqlite.exec('BEGIN IMMEDIATE');
    const ensureColumn = (table: 'devices' | 'jobs', column: string, definition: string): boolean => {
      const columns = sqlite.prepare(`PRAGMA table_info(${table})`).all();
      if (columns.some((entry) => entry.name === column)) return false;
      sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      return true;
    };
    ensureColumn('devices', 'max_actions_per_day', 'INTEGER NOT NULL DEFAULT 20');
    if (ensureColumn('jobs', 'requested_device_id', 'TEXT')) {
      sqlite.exec(`UPDATE jobs SET requested_device_id = device_id
        WHERE device_id IS NOT NULL AND (status = 'pending'
          OR CASE WHEN json_valid(payload) THEN json_extract(payload, '$.target_tag') END IS NULL)`);
    }
    ensureColumn('jobs', 'result_url', 'TEXT');
    ensureColumn('jobs', 'error_message', 'TEXT');
    sqlite.exec('COMMIT');
  } catch (error) {
    sqlite.close();
    throw error;
  }

  let closed = false;

  return {
    dbPath,
    sqlite,
    close: () => {
      if (closed) return;
      closed = true;
      sqlite.close();
    },
    isClosed: () => closed,
  };
}
