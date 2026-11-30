import {
  ACTIVITY_LEVELS,
  ACTIVITY_STATUSES,
  ListActivityLogsQuerySchema,
} from '../../../shared/src/index.ts';
import type {
  ActivityCategory,
  ActivityLevel,
  ActivityLogRecord,
  ActivityStatus,
  ListActivityLogsQueryInput,
} from '../../../shared/src/index.ts';
import type { HubDatabase } from './database.ts';

export interface RecordActivityInput {
  ts?: number;
  level?: ActivityLevel;
  category: ActivityCategory;
  device_id?: string | null;
  action: string;
  status?: ActivityStatus;
  duration_ms?: number | null;
  summary: string;
  details?: Record<string, unknown>;
}

interface ActivityLogRow {
  id: number;
  ts: number;
  level: ActivityLevel;
  category: ActivityCategory;
  device_id: string | null;
  action: string;
  status: ActivityStatus;
  duration_ms: number | null;
  summary: string;
  details: string;
}

export type ActivityListener = (record: ActivityLogRecord) => void;

function safeParseDetails(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export class ActivityLogStore {
  private readonly db: HubDatabase;
  private readonly subscribers = new Set<ActivityListener>();

  constructor(db: HubDatabase) {
    this.db = db;
  }

  record(entry: RecordActivityInput): ActivityLogRecord | null {
    if (this.db.isClosed()) {
      return null;
    }

    const ts = entry.ts ?? Date.now();
    const level = entry.level ?? ACTIVITY_LEVELS.INFO;
    const status = entry.status ?? ACTIVITY_STATUSES.OK;
    const deviceId = entry.device_id ?? null;
    const durationMs =
      typeof entry.duration_ms === 'number' && Number.isFinite(entry.duration_ms)
        ? Math.max(0, Math.round(entry.duration_ms))
        : null;
    const details = entry.details ?? {};

    const stmt = this.db.sqlite.prepare(`
      INSERT INTO activity_logs (ts, level, category, device_id, action, status, duration_ms, summary, details)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(
      ts,
      level,
      entry.category,
      deviceId,
      entry.action,
      status,
      durationMs,
      entry.summary,
      JSON.stringify(details),
    );

    const record: ActivityLogRecord = {
      id: Number(info.lastInsertRowid),
      ts,
      level,
      category: entry.category,
      device_id: deviceId,
      action: entry.action,
      status,
      duration_ms: durationMs,
      summary: entry.summary,
      details,
    };

    for (const listener of Array.from(this.subscribers)) {
      try {
        listener(record);
      } catch {
        // Subscriber errors must never disrupt event recording.
      }
    }

    return record;
  }

  list(rawQuery: ListActivityLogsQueryInput = {}): ActivityLogRecord[] {
    if (this.db.isClosed()) {
      return [];
    }

    const query = ListActivityLogsQuerySchema.parse(rawQuery);
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (query.device_id) {
      conditions.push('device_id = ?');
      params.push(query.device_id);
    }
    if (query.category) {
      conditions.push('category = ?');
      params.push(query.category);
    }
    if (query.level) {
      conditions.push('level = ?');
      params.push(query.level);
    }
    if (query.status) {
      conditions.push('status = ?');
      params.push(query.status);
    }
    if (query.before_id !== undefined) {
      conditions.push('id < ?');
      params.push(query.before_id);
    }
    if (query.search) {
      const pattern = `%${query.search.toLowerCase()}%`;
      conditions.push(
        "(LOWER(summary) LIKE ? OR LOWER(action) LIKE ? OR LOWER(COALESCE(device_id, '')) LIKE ?)",
      );
      params.push(pattern, pattern, pattern);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(query.limit);

    const stmt = this.db.sqlite.prepare(`
      SELECT id, ts, level, category, device_id, action, status, duration_ms, summary, details
      FROM activity_logs
      ${where}
      ORDER BY id DESC
      LIMIT ?
    `);
    const rows = stmt.all(...params) as unknown as ActivityLogRow[];
    return rows.map((row) => ({
      id: row.id,
      ts: row.ts,
      level: row.level,
      category: row.category,
      device_id: row.device_id,
      action: row.action,
      status: row.status,
      duration_ms: row.duration_ms,
      summary: row.summary,
      details: safeParseDetails(row.details),
    }));
  }

  subscribe(listener: ActivityListener): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  clearSubscribers(): void {
    this.subscribers.clear();
  }
}
