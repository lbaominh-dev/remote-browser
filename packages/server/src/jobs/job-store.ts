import { randomUUID } from 'node:crypto';
import { JOB_STAGES, JOB_STATUSES } from '../../../shared/src/index.ts';
import type { JobRecord, JobStage, JobStatus } from '../../../shared/src/index.ts';
import type { HubDatabase } from '../db/database.ts';

type JobRow = Omit<JobRecord, 'payload'> & { payload: string };

export interface CreateJobInput {
  id?: string;
  device_id?: string | null;
  workflow: string;
  payload?: Record<string, unknown>;
  scheduled_at?: number | null;
}

export interface JobInteraction {
  key: string;
  targetUrl: string;
  contentHash: string;
}

export interface RecoverStuckJobsResult {
  requeued: number;
  failedSubmitting: number;
}

export type JobResult = { url: string | null } | { error: string; message?: string };
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const FIELDS = 'id, device_id, requested_device_id, workflow, payload, status, stage, error_reason, error_message, result_url, scheduled_at, updated_at, created_at';

function rowToRecord(row: JobRow): JobRecord {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.payload);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed;
  } catch {
    // Legacy records may contain malformed payloads. The workflow validates them on dispatch.
  }
  return { ...row, payload };
}

export class JobStore {
  private readonly db: HubDatabase;

  constructor(db: HubDatabase) {
    this.db = db;
  }

  createJob(input: CreateJobInput, now = Date.now()): JobRecord {
    const id = input.id ?? `job-${randomUUID()}`;
    const deviceId = input.device_id ?? null;
    this.db.sqlite.prepare(`
      INSERT INTO jobs (id, device_id, requested_device_id, workflow, payload, scheduled_at, updated_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, deviceId, deviceId, input.workflow, JSON.stringify(input.payload ?? {}), input.scheduled_at ?? null, now, now);
    return this.getJob(id)!;
  }

  createJobs(inputs: CreateJobInput[], now = Date.now()): JobRecord[] {
    return this.transaction(() => inputs.map((input) => this.createJob(input, now)));
  }

  getJob(id: string): JobRecord | null {
    const row = this.db.sqlite.prepare(`SELECT ${FIELDS} FROM jobs WHERE id = ?`).get(id) as JobRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  listJobs(filter: { status?: JobStatus; device_id?: string; limit?: number } = {}): JobRecord[] {
    const rows = this.db.sqlite.prepare(`
      SELECT ${FIELDS} FROM jobs
      WHERE (? IS NULL OR status = ?) AND (? IS NULL OR device_id = ?)
      ORDER BY created_at DESC, rowid DESC LIMIT ?
    `).all(filter.status ?? null, filter.status ?? null, filter.device_id ?? null, filter.device_id ?? null, filter.limit ?? -1) as unknown as JobRow[];
    return rows.map(rowToRecord);
  }

  getDuePendingJobs(now = Date.now()): JobRecord[] {
    const rows = this.db.sqlite.prepare(`
      SELECT ${FIELDS} FROM jobs
      WHERE status = 'pending' AND (scheduled_at IS NULL OR scheduled_at <= ?)
      ORDER BY COALESCE(scheduled_at, created_at), created_at, rowid
    `).all(now) as unknown as JobRow[];
    return rows.map(rowToRecord);
  }

  getInteractionState(key: string): 'reserved' | 'submitting' | 'confirmed' | 'uncertain' | undefined {
    const row = this.db.sqlite.prepare('SELECT status FROM interaction_logs WHERE dedupe_key = ?')
      .get(key) as { status: 'reserved' | 'submitting' | 'confirmed' | 'uncertain' } | undefined;
    return row?.status;
  }

  getUsage(deviceId: string, now: number): { hourly: number; daily: number } {
    return this.db.sqlite.prepare(`
      SELECT COUNT(CASE WHEN submitted_at > ? THEN 1 END) AS hourly, COUNT(*) AS daily
      FROM interaction_logs WHERE device_id = ? AND submitted_at > ?
    `).get(now - HOUR_MS, deviceId, now - DAY_MS) as { hourly: number; daily: number };
  }

  markRunning(id: string, deviceId: string, stage: JobStage | null = null, now = Date.now(), interaction?: JobInteraction): boolean {
    return this.transaction(() => {
      if (interaction && this.getInteractionState(interaction.key)) return false;
      const claimed = this.db.sqlite.prepare(`
        UPDATE jobs SET status = 'running', device_id = ?, stage = ?, error_reason = NULL, updated_at = ?
        WHERE id = ? AND status = 'pending'
      `).run(deviceId, stage, now, id);
      if (!claimed.changes) return false;
      if (interaction) {
        this.db.sqlite.prepare(`
          INSERT INTO interaction_logs (dedupe_key, job_id, device_id, target_url, content_hash, status)
          VALUES (?, ?, ?, ?, ?, 'reserved')
        `).run(interaction.key, id, deviceId, interaction.targetUrl, interaction.contentHash);
      }
      return true;
    });
  }

  updateStage(id: string, stage: JobStage, now = Date.now()): void {
    if (this.db.isClosed()) throw new Error('Cannot update a job after Hub shutdown');
    this.transaction(() => {
      const updated = this.db.sqlite.prepare(`
        UPDATE jobs SET stage = ?, updated_at = ?
        WHERE id = ? AND status = 'running' AND stage IS NOT 'submitting'
      `).run(stage, now, id);
      if (!updated.changes) throw new Error('Job is no longer eligible to submit');
      if (stage === JOB_STAGES.SUBMITTING) {
        this.db.sqlite.prepare(`
          UPDATE interaction_logs SET status = 'submitting', submitted_at = ? WHERE job_id = ? AND status = 'reserved'
        `).run(now, id);
      }
    });
  }

  finish(id: string, result: JobResult, now = Date.now()): void {
    if (this.db.isClosed()) return;
    this.transaction(() => {
      const success = 'url' in result;
      const updated = this.db.sqlite.prepare(`
        UPDATE jobs SET status = ?, result_url = ?, error_reason = ?, error_message = ?, updated_at = ?
        WHERE id = ? AND status = 'running'
      `).run(success ? JOB_STATUSES.DONE : JOB_STATUSES.FAILED,
        success ? result.url : null, success ? null : result.error, success ? null : result.message ?? null, now, id);
      if (!updated.changes) return;
      this.db.sqlite.prepare(`
        UPDATE interaction_logs SET status = ?, result_url = ?
        WHERE job_id = ? AND status = 'submitting'
      `).run(success ? 'confirmed' : 'uncertain', success ? result.url : null, id);
      this.db.sqlite.prepare("DELETE FROM interaction_logs WHERE job_id = ? AND status = 'reserved'").run(id);
    });
  }

  failPending(id: string, reason: string, now = Date.now()): boolean {
    return Boolean(this.db.sqlite.prepare(`
      UPDATE jobs SET status = 'failed', error_reason = ?, updated_at = ? WHERE id = ? AND status = 'pending'
    `).run(reason, now, id).changes);
  }

  recoverStuckJobs(now = Date.now()): RecoverStuckJobsResult {
    return this.transaction(() => {
      const failed = this.db.sqlite.prepare(`
        UPDATE jobs SET status = 'failed', error_reason = 'SERVER_CRASHED_DURING_SUBMIT', updated_at = ?
        WHERE status = 'running' AND stage = 'submitting'
      `).run(now);
      this.db.sqlite.prepare("UPDATE interaction_logs SET status = 'uncertain' WHERE status = 'submitting'").run();
      const requeued = this.db.sqlite.prepare(`
        UPDATE jobs SET status = 'pending', device_id = requested_device_id, stage = NULL, error_reason = NULL, updated_at = ?
        WHERE status = 'running' AND stage IS NOT 'submitting'
      `).run(now);
      this.db.sqlite.prepare("DELETE FROM interaction_logs WHERE status = 'reserved'").run();
      return { requeued: Number(requeued.changes), failedSubmitting: Number(failed.changes) };
    });
  }

  private transaction<T>(fn: () => T): T {
    this.db.sqlite.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.sqlite.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.sqlite.exec('ROLLBACK');
      throw error;
    }
  }
}
