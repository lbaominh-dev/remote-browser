import { createHash, randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { WebSocket } from 'ws';
import type { RawData } from 'ws';
import {
  ACTION_PARAM_SCHEMAS,
  ACTIVITY_CATEGORIES,
  ACTIVITY_LEVELS,
  ACTIVITY_STATUSES,
  ANOMALY_TYPES,
  CreateDeviceInputSchema,
  DEVICE_DB_STATUSES,
  DEVICE_RUNTIME_STATES,
  ERROR_CODES,
  ListDevicesQuerySchema,
  PlatformError,
  RPC_ACTIONS,
  RpcResponseSchema,
  UpdateDeviceInputSchema,
  WsControlMessageSchema,
  isPlatformError,
} from '../../../shared/src/index.ts';
import type {
  AnomalyType,
  ClickParamsInput,
  ClientAnomalyFlag,
  ClientInfo,
  CreateDeviceInputRaw,
  DeviceDbStatus,
  DeviceMeta,
  DeviceRecord,
  DeviceRuntimeState,
  DeviceView,
  ListDevicesQuery,
  NavigateParamsInput,
  PressKeyParamsInput,
  RpcAction,
  ScreenshotParamsInput,
  ScrollParamsInput,
  SnapshotParamsInput,
  SnapshotResult,
  TypeParamsInput,
  UpdateDeviceInput,
} from '../../../shared/src/index.ts';
import type { ActivityLogStore } from '../db/activity-log.ts';
import type { HubDatabase } from '../db/database.ts';
import type { ClientSocket, ScreenshotResult, SendCommandOptions } from './client-manager.ts';

export type { ClientSocket, ScreenshotResult, SendCommandOptions };

export interface DeviceManagerOptions {
  db: HubDatabase;
  activityLog?: ActivityLogStore;
  defaultTimeoutMs?: number;
  zombieStaleMs?: number;
  maxQueueSize?: number;
}

export interface CreateDeviceResult {
  device: DeviceView;
  pairing_token: string;
}

export interface DeviceFlagInput {
  type: AnomalyType;
  reason: string;
  url?: string;
  debug_screenshot?: string | null;
  flagged_at?: string;
}

interface DeviceRow {
  id: string;
  name: string;
  token_hash: string;
  tags: string;
  status: DeviceDbStatus;
  max_actions_per_hour: number;
  max_actions_per_day: number;
  meta: string;
  last_seen_at: number | null;
  created_at: number;
}

interface PendingRequest {
  id: string;
  action: RpcAction;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  settled: Promise<void>;
  markSettled: () => void;
  timer: ReturnType<typeof setTimeout>;
}

interface QueuedCommand {
  id: string;
  action: RpcAction;
  params: Record<string, unknown>;
  timeoutMs: number;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

interface LiveSession {
  deviceId: string;
  socket: ClientSocket;
  connectedAt: number;
  lastHeartbeatAt: number;
  debuggerAttached: boolean;
  attachedTabId: number | null;
  attachedTabUrl: string | null;
  attachedTabTitle: string | null;
  activeRequest: PendingRequest | null;
  queue: QueuedCommand[];
}

function rawDataToString(rawData: RawData | string): string {
  if (typeof rawData === 'string') return rawData;
  if (Buffer.isBuffer(rawData)) return rawData.toString('utf8');
  if (Array.isArray(rawData)) return Buffer.concat(rawData).toString('utf8');
  return Buffer.from(rawData).toString('utf8');
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function safeParseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function hashPairingToken(plaintext: string): string {
  return createHash('sha256').update(plaintext).digest('hex');
}

export function generatePairingToken(): string {
  return randomBytes(32).toString('hex');
}

function truncate(value: string, maxLen: number): string {
  return value.length > maxLen ? `${value.slice(0, maxLen)}...` : value;
}

function summarizeCommandSuccess(
  action: RpcAction,
  params: Record<string, unknown>,
  result: unknown,
): { summary: string; details: Record<string, unknown> } {
  const resObj =
    result && typeof result === 'object' ? (result as Record<string, unknown>) : undefined;

  switch (action) {
    case RPC_ACTIONS.NAVIGATE: {
      const url = typeof params.url === 'string' ? params.url : '';
      return {
        summary: `navigate -> ${truncate(url, 120)}`,
        details: { url, waitUntil: params.waitUntil, title: resObj?.title },
      };
    }
    case RPC_ACTIONS.SNAPSHOT: {
      const postsCount = Array.isArray(resObj?.posts) ? resObj.posts.length : 0;
      const elementsCount = Array.isArray(resObj?.elements) ? resObj.elements.length : 0;
      const url = typeof resObj?.url === 'string' ? resObj.url : undefined;
      return {
        summary: `snapshot (${postsCount} posts, ${elementsCount} elements)`,
        details: { url, postsCount, elementsCount },
      };
    }
    case RPC_ACTIONS.SCREENSHOT: {
      const format = typeof resObj?.format === 'string' ? resObj.format : String(params.format ?? 'png');
      const b64Len = typeof resObj?.data === 'string' ? resObj.data.length : 0;
      const approxBytes = Math.floor((b64Len * 3) / 4);
      return {
        summary: `screenshot (${format}, ${approxBytes} bytes)`,
        details: { format, fullPage: Boolean(params.fullPage), bytes: approxBytes },
      };
    }
    case RPC_ACTIONS.CLICK: {
      const target =
        typeof params.ai_id === 'string'
          ? `ai_id=${params.ai_id}`
          : `selector=${String(params.selector ?? '')}`;
      return {
        summary: `click ${truncate(target, 80)}`,
        details: {
          ai_id: params.ai_id,
          selector: params.selector,
          button: params.button,
          clickCount: params.clickCount,
        },
      };
    }
    case RPC_ACTIONS.TYPE: {
      const text = typeof params.text === 'string' ? params.text : '';
      const target =
        typeof params.ai_id === 'string'
          ? `ai_id=${params.ai_id}`
          : `selector=${String(params.selector ?? '')}`;
      return {
        summary: `type ${truncate(target, 60)} (${Array.from(text).length} chars)`,
        details: {
          ai_id: params.ai_id,
          selector: params.selector,
          textPreview: truncate(text, 80),
          length: Array.from(text).length,
          humanize: params.humanize,
        },
      };
    }
    case RPC_ACTIONS.SCROLL: {
      return {
        summary: `scroll (${String(params.steps ?? 3)} steps, deltaY=${String(params.deltaY ?? 500)})`,
        details: {
          steps: params.steps,
          deltaY: params.deltaY,
          deltaX: params.deltaX,
          totalDeltaY: resObj?.totalDeltaY,
        },
      };
    }
    case RPC_ACTIONS.PRESS_KEY: {
      return {
        summary: `press_key ${String(params.key ?? '')}`,
        details: { key: params.key, modifiers: params.modifiers },
      };
    }
  }
}

export class DeviceManager {
  private readonly db: HubDatabase;
  private readonly activityLog: ActivityLogStore | null;
  private readonly sessions = new Map<string, LiveSession>();
  private readonly workflowOwners = new Map<string, { owner: symbol; session: LiveSession }>();
  private readonly defaultTimeoutMs: number;
  private readonly zombieStaleMs: number;
  private readonly maxQueueSize: number;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private shuttingDown = false;

  constructor(options: DeviceManagerOptions) {
    this.db = options.db;
    this.activityLog = options.activityLog ?? null;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.zombieStaleMs = options.zombieStaleMs ?? 45_000;
    this.maxQueueSize = options.maxQueueSize ?? 50;
  }

  // --- Persistent Layer (SQLite `devices`) ---

  createDevice(rawInput: CreateDeviceInputRaw): CreateDeviceResult {
    const input = CreateDeviceInputSchema.parse(rawInput);
    const id = input.id ?? `dev-${randomUUID().slice(0, 8)}`;
    const pairingToken = generatePairingToken();
    const tokenHash = hashPairingToken(pairingToken);
    const now = Date.now();

    const stmt = this.db.sqlite.prepare(`
      INSERT INTO devices (id, name, token_hash, tags, status, max_actions_per_hour, max_actions_per_day, meta, last_seen_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
    `);
    stmt.run(
      id,
      input.name,
      tokenHash,
      JSON.stringify(input.tags),
      DEVICE_DB_STATUSES.ACTIVE,
      input.max_actions_per_hour,
      input.max_actions_per_day,
      JSON.stringify(input.meta),
      now,
    );

    const device = this.getDevice(id);
    if (!device) {
      throw new Error(`Failed to load newly created device "${id}"`);
    }

    this.activityLog?.record({
      category: ACTIVITY_CATEGORIES.DEVICE,
      device_id: id,
      action: 'device_created',
      summary: `Created device "${device.name}" (${id})`,
      details: {
        name: device.name,
        tags: device.tags,
        max_actions_per_hour: device.max_actions_per_hour,
        max_actions_per_day: device.max_actions_per_day,
      },
    });

    return {
      device,
      pairing_token: pairingToken,
    };
  }

  authenticateToken(plaintextToken: string): DeviceRecord | null {
    if (!plaintextToken) return null;
    const tokenHash = hashPairingToken(plaintextToken);
    const stmt = this.db.sqlite.prepare(`
      SELECT id, name, token_hash, tags, status, max_actions_per_hour, max_actions_per_day, meta, last_seen_at, created_at
      FROM devices
      WHERE token_hash = ?
    `);
    const row = stmt.get(tokenHash) as DeviceRow | undefined;
    if (!row) return null;
    if (row.status === DEVICE_DB_STATUSES.REVOKED) {
      return null;
    }
    return this.rowToRecord(row);
  }

  updateDevice(id: string, rawPatch: UpdateDeviceInput): DeviceView | null {
    const patch = UpdateDeviceInputSchema.parse(rawPatch);
    const existingRow = this.getRowById(id);
    if (!existingRow) return null;

    const existingRecord = this.rowToRecord(existingRow);
    if (
      existingRecord.status === DEVICE_DB_STATUSES.REVOKED &&
      (patch.status !== undefined || patch.clear_flag === true)
    ) {
      throw new Error(`DEVICE_REVOKED_IMMUTABLE: Cannot change status of revoked device "${id}"`);
    }

    const nextName = patch.name ?? existingRecord.name;
    const nextTags = patch.tags ?? existingRecord.tags;
    const nextMaxActions = patch.max_actions_per_hour ?? existingRecord.max_actions_per_hour;
    const nextDailyLimit = patch.max_actions_per_day ?? existingRecord.max_actions_per_day;
    const nextMeta: DeviceMeta = { ...existingRecord.meta };

    let nextStatus: DeviceDbStatus = existingRecord.status;
    if (patch.clear_flag) {
      delete nextMeta.flagReason;
      delete nextMeta.flagType;
      delete nextMeta.flagScreenshot;
      delete nextMeta.flaggedAt;
      delete nextMeta.flagUrl;
      if (nextStatus === DEVICE_DB_STATUSES.FLAGGED) {
        nextStatus = DEVICE_DB_STATUSES.ACTIVE;
      }
    }
    if (patch.status !== undefined) {
      if (existingRecord.status === DEVICE_DB_STATUSES.FLAGGED && patch.status === DEVICE_DB_STATUSES.ACTIVE) {
        delete nextMeta.flagReason;
        delete nextMeta.flagType;
        delete nextMeta.flagScreenshot;
        delete nextMeta.flaggedAt;
        delete nextMeta.flagUrl;
      }
      nextStatus = patch.status;
    }

    const stmt = this.db.sqlite.prepare(`
      UPDATE devices
      SET name = ?, tags = ?, status = ?, max_actions_per_hour = ?, max_actions_per_day = ?, meta = ?
      WHERE id = ?
    `);
    stmt.run(
      nextName,
      JSON.stringify(nextTags),
      nextStatus,
      nextMaxActions,
      nextDailyLimit,
      JSON.stringify(nextMeta),
      id,
    );

    this.activityLog?.record({
      category: ACTIVITY_CATEGORIES.DEVICE,
      device_id: id,
      action: 'device_updated',
      summary: `Updated device "${nextName}" (${id})`,
      details: {
        status: nextStatus,
        tags: nextTags,
        max_actions_per_hour: nextMaxActions,
        max_actions_per_day: nextDailyLimit,
        clear_flag: Boolean(patch.clear_flag),
      },
    });

    return this.getDevice(id);
  }

  rotateToken(id: string): CreateDeviceResult | null {
    const existingRow = this.getRowById(id);
    if (!existingRow) return null;

    const pairingToken = generatePairingToken();
    const tokenHash = hashPairingToken(pairingToken);

    const stmt = this.db.sqlite.prepare(`
      UPDATE devices SET token_hash = ? WHERE id = ?
    `);
    stmt.run(tokenHash, id);

    this.forceDisconnectSession(id, 4001, 'Token rotated');

    this.activityLog?.record({
      category: ACTIVITY_CATEGORIES.DEVICE,
      device_id: id,
      action: 'token_rotated',
      summary: `Rotated pairing token for device "${id}"`,
    });

    const device = this.getDevice(id);
    if (!device) return null;

    return {
      device,
      pairing_token: pairingToken,
    };
  }

  revokeDevice(id: string): DeviceView | null {
    const existingRow = this.getRowById(id);
    if (!existingRow) return null;

    const stmt = this.db.sqlite.prepare(`
      UPDATE devices SET status = ? WHERE id = ?
    `);
    stmt.run(DEVICE_DB_STATUSES.REVOKED, id);

    this.forceDisconnectSession(id, 4001, 'Device revoked');

    this.activityLog?.record({
      level: ACTIVITY_LEVELS.WARN,
      category: ACTIVITY_CATEGORIES.DEVICE,
      device_id: id,
      action: 'device_revoked',
      summary: `Revoked device "${id}"`,
    });

    return this.getDevice(id);
  }

  deleteDevice(id: string): boolean {
    const existingRow = this.getRowById(id);
    if (!existingRow) return false;

    this.forceDisconnectSession(id, 4001, 'Device deleted');

    const stmt = this.db.sqlite.prepare(`DELETE FROM devices WHERE id = ?`);
    const info = stmt.run(id);
    const deleted = Number(info.changes) > 0;
    if (deleted) {
      this.activityLog?.record({
        level: ACTIVITY_LEVELS.WARN,
        category: ACTIVITY_CATEGORIES.DEVICE,
        device_id: id,
        action: 'device_deleted',
        summary: `Deleted device "${id}"`,
      });
    }
    return deleted;
  }

  flagDevice(id: string, anomaly: DeviceFlagInput): boolean {
    const existingRow = this.getRowById(id);
    if (!existingRow) return false;

    const record = this.rowToRecord(existingRow);
    const nextMeta: DeviceMeta = {
      ...record.meta,
      flagType: anomaly.type,
      flagReason: anomaly.reason,
      flagScreenshot: anomaly.debug_screenshot ?? null,
      flaggedAt: anomaly.flagged_at ?? new Date().toISOString(),
    };
    if (anomaly.url !== undefined) {
      nextMeta.flagUrl = anomaly.url;
    }

    const stmt = this.db.sqlite.prepare(`
      UPDATE devices SET status = ?, meta = ? WHERE id = ?
    `);
    stmt.run(DEVICE_DB_STATUSES.FLAGGED, JSON.stringify(nextMeta), id);

    this.activityLog?.record({
      level: ACTIVITY_LEVELS.WARN,
      category: ACTIVITY_CATEGORIES.DEVICE,
      device_id: id,
      action: 'device_flagged',
      status: ACTIVITY_STATUSES.HALTED,
      summary: `Flagged device "${id}" (${anomaly.type}): ${anomaly.reason}`,
      details: {
        type: anomaly.type,
        reason: anomaly.reason,
        url: anomaly.url,
        debug_screenshot: anomaly.debug_screenshot
          ? path.basename(anomaly.debug_screenshot)
          : null,
      },
    });
    return true;
  }

  clearDeviceFlag(id: string): boolean {
    const existingRow = this.getRowById(id);
    if (!existingRow || existingRow.status !== DEVICE_DB_STATUSES.FLAGGED) {
      return false;
    }

    const record = this.rowToRecord(existingRow);
    const nextMeta: DeviceMeta = { ...record.meta };
    delete nextMeta.flagReason;
    delete nextMeta.flagType;
    delete nextMeta.flagScreenshot;
    delete nextMeta.flaggedAt;
    delete nextMeta.flagUrl;

    const stmt = this.db.sqlite.prepare(`
      UPDATE devices SET status = ?, meta = ? WHERE id = ?
    `);
    stmt.run(DEVICE_DB_STATUSES.ACTIVE, JSON.stringify(nextMeta), id);

    this.activityLog?.record({
      category: ACTIVITY_CATEGORIES.DEVICE,
      device_id: id,
      action: 'device_flag_cleared',
      summary: `Cleared anomaly flag on device "${id}"`,
    });
    return true;
  }

  isDeviceFlagged(id: string): boolean {
    const row = this.getRowById(id);
    return row?.status === DEVICE_DB_STATUSES.FLAGGED;
  }

  getDeviceFlag(id: string): ClientAnomalyFlag | null {
    const row = this.getRowById(id);
    if (!row || row.status !== DEVICE_DB_STATUSES.FLAGGED) {
      return null;
    }
    const record = this.rowToRecord(row);
    const rawType = record.meta.flagType;
    const validType: AnomalyType =
      rawType === ANOMALY_TYPES.CHECKPOINT ||
      rawType === ANOMALY_TYPES.LOGIN_WALL ||
      rawType === ANOMALY_TYPES.FEATURE_BLOCK
        ? rawType
        : ANOMALY_TYPES.CHECKPOINT;

    return {
      client_id: record.id,
      type: validType,
      reason:
        typeof record.meta.flagReason === 'string'
          ? record.meta.flagReason
          : 'Device flagged for manual review',
      url: typeof record.meta.flagUrl === 'string' ? record.meta.flagUrl : undefined,
      flagged_at:
        typeof record.meta.flaggedAt === 'string'
          ? record.meta.flaggedAt
          : new Date(record.created_at).toISOString(),
      debug_screenshot:
        typeof record.meta.flagScreenshot === 'string' ? record.meta.flagScreenshot : null,
    };
  }

  getFlaggedDevices(): ClientAnomalyFlag[] {
    const stmt = this.db.sqlite.prepare(`
      SELECT id FROM devices WHERE status = ? ORDER BY created_at ASC
    `);
    const rows = stmt.all(DEVICE_DB_STATUSES.FLAGGED) as Array<{ id: string }>;
    const flags: ClientAnomalyFlag[] = [];
    for (const row of rows) {
      const flag = this.getDeviceFlag(row.id);
      if (flag) flags.push(flag);
    }
    return flags;
  }

  getDevice(id: string): DeviceView | null {
    const row = this.getRowById(id);
    if (!row) return null;
    return this.toDeviceView(row);
  }

  listDevices(rawFilter: Partial<ListDevicesQuery> = {}): DeviceView[] {
    const filter = ListDevicesQuerySchema.parse(rawFilter);
    const stmt = this.db.sqlite.prepare(`
      SELECT id, name, token_hash, tags, status, max_actions_per_hour, max_actions_per_day, meta, last_seen_at, created_at
      FROM devices
      ORDER BY created_at ASC
    `);
    const rows = stmt.all() as unknown as DeviceRow[];

    const result: DeviceView[] = [];
    for (const row of rows) {
      const view = this.toDeviceView(row);
      if (filter.state && view.state !== filter.state) continue;
      if (filter.tag && !view.tags.includes(filter.tag)) continue;
      if (filter.only_online === true && !view.online) continue;
      result.push(view);
    }
    return result;
  }

  // --- Phase 1 Compatibility Helpers (`ClientInfo`) ---

  listClients(): ClientInfo[] {
    const result: ClientInfo[] = [];
    for (const session of this.sessions.values()) {
      const info = this.sessionToClientInfo(session);
      if (info) result.push(info);
    }
    return result;
  }

  getClient(deviceId: string): ClientInfo | undefined {
    const session = this.sessions.get(deviceId);
    if (!session) return undefined;
    return this.sessionToClientInfo(session) ?? undefined;
  }

  // --- Live Runtime Layer (`Map<deviceId, LiveSession>`) ---

  registerSession(deviceId: string, socket: ClientSocket, meta?: DeviceMeta): void {
    const existing = this.sessions.get(deviceId);
    if (existing) {
      this.sessions.delete(deviceId);
      this.rejectSessionWork(
        existing,
        new PlatformError(
          ERROR_CODES.CLIENT_OFFLINE,
          `Device "${deviceId}" replaced by a new connection`,
        ),
      );
      try {
        existing.socket.close(4002, 'Replaced by new connection');
      } catch {
        // Ignore close errors on stale socket.
      }
      this.activityLog?.record({
        level: ACTIVITY_LEVELS.WARN,
        category: ACTIVITY_CATEGORIES.DEVICE,
        device_id: deviceId,
        action: 'ws_replaced',
        summary: `Replaced existing WebSocket session for "${deviceId}" (4002)`,
      });
    }

    const now = Date.now();
    const attachedTabId =
      typeof meta?.attachedTabId === 'number' && Number.isInteger(meta.attachedTabId)
        ? meta.attachedTabId
        : null;
    const debuggerAttached =
      typeof meta?.debuggerAttached === 'boolean'
        ? meta.debuggerAttached
        : attachedTabId !== null;
    const attachedTabUrl = typeof meta?.url === 'string' && meta.url ? meta.url : null;
    const attachedTabTitle = typeof meta?.title === 'string' && meta.title ? meta.title : null;

    const session: LiveSession = {
      deviceId,
      socket,
      connectedAt: now,
      lastHeartbeatAt: now,
      debuggerAttached,
      attachedTabId,
      attachedTabUrl,
      attachedTabTitle,
      activeRequest: null,
      queue: [],
    };
    this.sessions.set(deviceId, session);
    this.persistLastSeenAndMeta(deviceId, now, meta);

    this.activityLog?.record({
      category: ACTIVITY_CATEGORIES.DEVICE,
      device_id: deviceId,
      action: 'ws_connected',
      summary: `Device "${deviceId}" connected`,
      details: {
        lastIp: meta?.lastIp,
        chromeVersion: meta?.chromeVersion,
        os: meta?.os,
        extensionVersion: meta?.extensionVersion,
        debuggerAttached,
      },
    });
  }

  unregisterSession(deviceId: string, socket: ClientSocket): void {
    const session = this.sessions.get(deviceId);
    if (!session || session.socket !== socket) {
      return;
    }
    this.sessions.delete(deviceId);
    this.persistLastSeenAndMeta(deviceId, Date.now());
    this.rejectSessionWork(
      session,
      new PlatformError(ERROR_CODES.CLIENT_OFFLINE, `Device "${deviceId}" disconnected`),
    );

    this.activityLog?.record({
      category: ACTIVITY_CATEGORIES.DEVICE,
      device_id: deviceId,
      action: 'ws_disconnected',
      summary: `Device "${deviceId}" disconnected`,
    });
  }

  handleMessage(deviceId: string, socket: ClientSocket, rawData: RawData | string): void {
    const session = this.sessions.get(deviceId);
    if (!session || session.socket !== socket) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawDataToString(rawData));
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') {
      return;
    }

    if ('type' in parsed) {
      const control = WsControlMessageSchema.safeParse(parsed);
      if (!control.success) {
        return;
      }

      const now = Date.now();
      session.lastHeartbeatAt = now;

      switch (control.data.type) {
        case 'ping': {
          this.persistLastSeenAndMeta(deviceId, now);
          this.safeSend(session.socket, { type: 'pong', ts: control.data.ts });
          break;
        }
        case 'pong': {
          this.persistLastSeenAndMeta(deviceId, now);
          break;
        }
        case 'hello': {
          const md = control.data.metadata;
          if (md) {
            if (md.attachedTabId !== undefined) session.attachedTabId = md.attachedTabId;
            if (md.debuggerAttached !== undefined) session.debuggerAttached = md.debuggerAttached;
            if (md.url !== undefined) session.attachedTabUrl = md.url;
            if (md.title !== undefined) session.attachedTabTitle = md.title;
            this.persistLastSeenAndMeta(deviceId, now, {
              profileName: md.profileName,
              userAgent: md.userAgent,
              extensionVersion: md.extensionVersion,
            });
          } else {
            this.persistLastSeenAndMeta(deviceId, now);
          }
          break;
        }
        case 'status': {
          session.attachedTabId = control.data.attachedTabId;
          session.debuggerAttached = control.data.debuggerAttached;
          session.attachedTabUrl = control.data.url ?? null;
          session.attachedTabTitle = control.data.title ?? null;
          this.persistLastSeenAndMeta(deviceId, now);
          break;
        }
      }
      return;
    }

    if ('id' in parsed && 'ok' in parsed) {
      const rpcResp = RpcResponseSchema.safeParse(parsed);
      if (!rpcResp.success) {
        return;
      }
      session.lastHeartbeatAt = Date.now();

      const active = session.activeRequest;
      if (!active || active.id !== rpcResp.data.id) {
        return;
      }

      clearTimeout(active.timer);
      session.activeRequest = null;

      if (rpcResp.data.ok) {
        active.resolve(rpcResp.data.data);
      } else {
        const errPayload = rpcResp.data.error;
        active.reject(
          new PlatformError(
            errPayload?.code ?? ERROR_CODES.CDP_ERROR,
            errPayload?.message ?? 'Remote command failed',
            errPayload?.details,
          ),
        );
      }
      active.markSettled();

      if (!this.shuttingDown) {
        this.drainQueue(session);
      }
    }
  }

  acquireWorkflow(deviceId: string): { owner: symbol; release: () => void } {
    const session = this.sessions.get(deviceId);
    if (this.shuttingDown || !session || session.socket.readyState !== WebSocket.OPEN) {
      throw new PlatformError(ERROR_CODES.CLIENT_OFFLINE, `Client "${deviceId}" is offline or not connected`);
    }
    const device = this.getDevice(deviceId);
    if (device?.status !== DEVICE_DB_STATUSES.ACTIVE ||
        this.workflowOwners.has(deviceId) || session.activeRequest || session.queue.length > 0) {
      throw new PlatformError(ERROR_CODES.CLIENT_BUSY, `Client "${deviceId}" is not available for a workflow`);
    }
    const owner = Symbol();
    this.workflowOwners.set(deviceId, { owner, session });
    return { owner, release: () => { this.workflowOwners.delete(deviceId); } };
  }

  async sendCommand(
    deviceId: string,
    action: RpcAction,
    rawParams: unknown = {},
    options: SendCommandOptions = {},
  ): Promise<unknown> {
    if (this.shuttingDown) {
      throw new PlatformError(
        ERROR_CODES.CLIENT_OFFLINE,
        `Server is shutting down; refusing command "${action}" for device "${deviceId}"`,
      );
    }

    const schema = ACTION_PARAM_SCHEMAS[action];
    const validatedParams = schema.parse(rawParams ?? {}) as Record<string, unknown>;

    const session = this.sessions.get(deviceId);
    if (!session || session.socket.readyState !== WebSocket.OPEN) {
      throw new PlatformError(
        ERROR_CODES.CLIENT_OFFLINE,
        `Client "${deviceId}" is offline or not connected`,
      );
    }

    const workflow = this.workflowOwners.get(deviceId);
    if (workflow?.owner !== options.workflowOwner) {
      throw new PlatformError(ERROR_CODES.CLIENT_BUSY, `Client "${deviceId}" is reserved for a workflow`);
    }
    if (workflow && (workflow.session !== session || this.getRowById(deviceId)?.status !== DEVICE_DB_STATUSES.ACTIVE)) {
      throw new PlatformError(ERROR_CODES.CLIENT_OFFLINE, `Client "${deviceId}" was changed during the workflow`);
    }

    if (session.activeRequest !== null) {
      if (options.failIfBusy) {
        throw new PlatformError(
          ERROR_CODES.CLIENT_BUSY,
          `Client "${deviceId}" is busy executing request "${session.activeRequest.id}"`,
        );
      }
      if (session.queue.length >= this.maxQueueSize) {
        throw new PlatformError(
          ERROR_CODES.CLIENT_BUSY,
          `Client "${deviceId}" command queue is full (max ${this.maxQueueSize})`,
        );
      }
    }

    let timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    if (
      action === RPC_ACTIONS.NAVIGATE &&
      typeof validatedParams.timeoutMs === 'number' &&
      validatedParams.timeoutMs > 0
    ) {
      timeoutMs = Math.max(timeoutMs, validatedParams.timeoutMs + 2_000);
    }

    const startedAt = Date.now();
    const commandPromise = new Promise<unknown>((resolve, reject) => {
      session.queue.push({
        id: randomUUID(),
        action,
        params: validatedParams,
        timeoutMs,
        resolve,
        reject,
      });
      this.drainQueue(session);
    });

    try {
      const result = await commandPromise;
      const { summary, details } = summarizeCommandSuccess(action, validatedParams, result);
      this.activityLog?.record({
        category: ACTIVITY_CATEGORIES.COMMAND,
        device_id: deviceId,
        action,
        status: ACTIVITY_STATUSES.OK,
        duration_ms: Date.now() - startedAt,
        summary,
        details,
      });
      return result;
    } catch (err) {
      const code = isPlatformError(err) ? err.code : 'COMMAND_ERROR';
      const message = err instanceof Error ? err.message : String(err);
      this.activityLog?.record({
        level: ACTIVITY_LEVELS.ERROR,
        category: ACTIVITY_CATEGORIES.COMMAND,
        device_id: deviceId,
        action,
        status: ACTIVITY_STATUSES.ERROR,
        duration_ms: Date.now() - startedAt,
        summary: `${action} failed (${code}): ${truncate(message, 140)}`,
        details: {
          code,
          message,
        },
      });
      throw err;
    }
  }

  async navigate(
    deviceId: string,
    params: NavigateParamsInput,
    options?: SendCommandOptions,
  ): Promise<unknown> {
    return this.sendCommand(deviceId, RPC_ACTIONS.NAVIGATE, params, options);
  }

  async snapshot(
    deviceId: string,
    params: SnapshotParamsInput = {},
    options?: SendCommandOptions,
  ): Promise<SnapshotResult> {
    return (await this.sendCommand(
      deviceId,
      RPC_ACTIONS.SNAPSHOT,
      params,
      options,
    )) as SnapshotResult;
  }

  async screenshot(
    deviceId: string,
    params: ScreenshotParamsInput = {},
    options?: SendCommandOptions,
  ): Promise<ScreenshotResult> {
    return (await this.sendCommand(
      deviceId,
      RPC_ACTIONS.SCREENSHOT,
      params,
      options,
    )) as ScreenshotResult;
  }

  async click(
    deviceId: string,
    params: ClickParamsInput,
    options?: SendCommandOptions,
  ): Promise<unknown> {
    return this.sendCommand(deviceId, RPC_ACTIONS.CLICK, params, options);
  }

  async type(
    deviceId: string,
    params: TypeParamsInput,
    options?: SendCommandOptions,
  ): Promise<unknown> {
    return this.sendCommand(deviceId, RPC_ACTIONS.TYPE, params, options);
  }

  async scroll(
    deviceId: string,
    params: ScrollParamsInput = {},
    options?: SendCommandOptions,
  ): Promise<unknown> {
    return this.sendCommand(deviceId, RPC_ACTIONS.SCROLL, params, options);
  }

  async pressKey(
    deviceId: string,
    params: PressKeyParamsInput,
    options?: SendCommandOptions,
  ): Promise<unknown> {
    return this.sendCommand(deviceId, RPC_ACTIONS.PRESS_KEY, params, options);
  }

  // --- Connection Hygiene & Graceful Shutdown ---

  startZombieSweep(intervalMs = 30_000): void {
    if (this.sweepTimer !== null) return;
    this.sweepTimer = setInterval(() => {
      this.sweepZombieSessions();
    }, intervalMs);
    this.sweepTimer.unref();
  }

  stopZombieSweep(): void {
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  sweepZombieSessions(now = Date.now()): string[] {
    const evicted: string[] = [];
    for (const [deviceId, session] of this.sessions.entries()) {
      if (now - session.lastHeartbeatAt > this.zombieStaleMs) {
        evicted.push(deviceId);
        this.sessions.delete(deviceId);
        this.rejectSessionWork(
          session,
          new PlatformError(
            ERROR_CODES.CLIENT_OFFLINE,
            `Device "${deviceId}" evicted due to stale heartbeat (> ${this.zombieStaleMs}ms)`,
          ),
        );
        try {
          if (typeof session.socket.terminate === 'function') {
            session.socket.terminate();
          } else {
            session.socket.close(4000, 'Heartbeat timeout');
          }
        } catch {
          // Ignore terminate/close errors.
        }
        this.activityLog?.record({
          level: ACTIVITY_LEVELS.WARN,
          category: ACTIVITY_CATEGORIES.DEVICE,
          device_id: deviceId,
          action: 'ws_zombie_evicted',
          status: ACTIVITY_STATUSES.ERROR,
          summary: `Evicted stale zombie session for "${deviceId}" (> ${this.zombieStaleMs}ms)`,
        });
      }
    }
    return evicted;
  }

  async drainInFlight(maxWaitMs = 15_000): Promise<void> {
    this.shuttingDown = true;

    const inFlightPromises: Array<Promise<void>> = [];
    for (const session of this.sessions.values()) {
      if (session.queue.length > 0) {
        const queued = session.queue.splice(0, session.queue.length);
        for (const item of queued) {
          item.reject(
            new PlatformError(
              ERROR_CODES.CLIENT_OFFLINE,
              `Server shutting down before queued command "${item.action}" could start`,
            ),
          );
        }
      }
      if (session.activeRequest) {
        inFlightPromises.push(session.activeRequest.settled);
      }
    }

    if (inFlightPromises.length === 0) {
      return;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        Promise.allSettled(inFlightPromises),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, maxWaitMs);
        }),
      ]);
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  closeAllForShutdown(code = 1001, reason = 'Server restart'): void {
    this.shuttingDown = true;
    this.stopZombieSweep();

    const entries = Array.from(this.sessions.entries());
    this.sessions.clear();
    for (const [deviceId, session] of entries) {
      this.rejectSessionWork(
        session,
        new PlatformError(ERROR_CODES.CLIENT_OFFLINE, `Server shutting down (device "${deviceId}")`),
      );
      try {
        session.socket.close(code, reason);
      } catch {
        // Ignore close errors.
      }
    }
  }

  // --- Internal Helpers ---

  private forceDisconnectSession(deviceId: string, code: number, reason: string): void {
    const session = this.sessions.get(deviceId);
    if (!session) return;
    this.sessions.delete(deviceId);
    this.rejectSessionWork(
      session,
      new PlatformError(ERROR_CODES.CLIENT_OFFLINE, `Device "${deviceId}" disconnected: ${reason}`),
    );
    try {
      session.socket.close(code, reason);
    } catch {
      // Ignore close errors.
    }
  }

  private drainQueue(session: LiveSession): void {
    while (session.activeRequest === null && session.queue.length > 0 && !this.shuttingDown) {
      const current = this.sessions.get(session.deviceId);
      if (current !== session || session.socket.readyState !== WebSocket.OPEN) {
        this.rejectSessionWork(
          session,
          new PlatformError(
            ERROR_CODES.CLIENT_OFFLINE,
            `Client "${session.deviceId}" is no longer connected`,
          ),
        );
        return;
      }

      const next = session.queue.shift();
      if (!next) return;

      let markSettled = (): void => {};
      const settled = new Promise<void>((resolve) => {
        markSettled = resolve;
      });

      const timer = setTimeout(() => {
        if (session.activeRequest?.id !== next.id) {
          return;
        }
        session.activeRequest = null;
        next.reject(
          new PlatformError(
            ERROR_CODES.TIMEOUT,
            `Command "${next.action}" timed out after ${next.timeoutMs}ms on device "${session.deviceId}"`,
          ),
        );
        markSettled();
        if (!this.shuttingDown) {
          this.drainQueue(session);
        }
      }, next.timeoutMs);

      session.activeRequest = {
        id: next.id,
        action: next.action,
        resolve: next.resolve,
        reject: next.reject,
        settled,
        markSettled,
        timer,
      };

      try {
        session.socket.send(
          JSON.stringify({
            id: next.id,
            action: next.action,
            params: next.params,
          }),
        );
      } catch (err) {
        clearTimeout(timer);
        session.activeRequest = null;
        next.reject(
          new PlatformError(
            ERROR_CODES.CLIENT_OFFLINE,
            `Failed to send command to device "${session.deviceId}": ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        markSettled();
      }
    }
  }

  private rejectSessionWork(session: LiveSession, error: PlatformError): void {
    if (session.activeRequest) {
      clearTimeout(session.activeRequest.timer);
      const active = session.activeRequest;
      session.activeRequest = null;
      active.reject(error);
      active.markSettled();
    }

    if (session.queue.length > 0) {
      const queued = session.queue.splice(0, session.queue.length);
      for (const item of queued) {
        item.reject(error);
      }
    }
  }

  private getRowById(id: string): DeviceRow | undefined {
    if (this.db.isClosed()) return undefined;
    const stmt = this.db.sqlite.prepare(`
      SELECT id, name, token_hash, tags, status, max_actions_per_hour, max_actions_per_day, meta, last_seen_at, created_at
      FROM devices
      WHERE id = ?
    `);
    return stmt.get(id) as DeviceRow | undefined;
  }

  private persistLastSeenAndMeta(deviceId: string, lastSeenAt: number, metaPatch?: DeviceMeta): void {
    if (this.db.isClosed()) return;
    if (!metaPatch) {
      const stmt = this.db.sqlite.prepare(`UPDATE devices SET last_seen_at = ? WHERE id = ?`);
      stmt.run(lastSeenAt, deviceId);
      return;
    }

    const row = this.getRowById(deviceId);
    if (!row) return;
    const currentMeta = safeParseJsonObject(row.meta);
    const merged: Record<string, unknown> = { ...currentMeta };
    for (const [k, v] of Object.entries(metaPatch)) {
      if (v !== undefined) {
        merged[k] = v;
      }
    }
    const stmt = this.db.sqlite.prepare(`
      UPDATE devices SET last_seen_at = ?, meta = ? WHERE id = ?
    `);
    stmt.run(lastSeenAt, JSON.stringify(merged), deviceId);
  }

  private rowToRecord(row: DeviceRow): DeviceRecord {
    return {
      id: row.id,
      name: row.name,
      tags: safeParseStringArray(row.tags),
      status: row.status,
      max_actions_per_hour: row.max_actions_per_hour,
      max_actions_per_day: row.max_actions_per_day,
      meta: safeParseJsonObject(row.meta),
      last_seen_at: row.last_seen_at,
      created_at: row.created_at,
    };
  }

  private toDeviceView(row: DeviceRow): DeviceView {
    const record = this.rowToRecord(row);
    const session = this.sessions.get(row.id);
    const online = Boolean(session && session.socket.readyState === WebSocket.OPEN);
    const busy = Boolean(online && (session?.activeRequest !== null || this.workflowOwners.has(row.id)));

    let state: DeviceRuntimeState;
    if (record.status === DEVICE_DB_STATUSES.REVOKED) {
      state = DEVICE_RUNTIME_STATES.REVOKED;
    } else if (record.status === DEVICE_DB_STATUSES.PAUSED) {
      state = DEVICE_RUNTIME_STATES.PAUSED;
    } else if (record.status === DEVICE_DB_STATUSES.FLAGGED) {
      state = DEVICE_RUNTIME_STATES.FLAGGED;
    } else if (online) {
      state = busy ? DEVICE_RUNTIME_STATES.ONLINE_BUSY : DEVICE_RUNTIME_STATES.ONLINE_IDLE;
    } else {
      state = DEVICE_RUNTIME_STATES.OFFLINE;
    }

    return {
      ...record,
      state,
      online,
      busy,
      debugger_attached: online ? Boolean(session?.debuggerAttached) : false,
      attached_tab_id: online ? (session?.attachedTabId ?? null) : null,
      attached_tab_url: online ? (session?.attachedTabUrl ?? null) : null,
      attached_tab_title: online ? (session?.attachedTabTitle ?? null) : null,
      connected_at: online && session ? new Date(session.connectedAt).toISOString() : null,
      last_heartbeat_at: online && session ? new Date(session.lastHeartbeatAt).toISOString() : null,
      active_request_id: online && session ? (session.activeRequest?.id ?? null) : null,
    };
  }

  private sessionToClientInfo(session: LiveSession): ClientInfo | null {
    const row = this.getRowById(session.deviceId);
    const meta = row ? safeParseJsonObject(row.meta) : {};
    const profileName =
      typeof meta.profileName === 'string' && meta.profileName
        ? meta.profileName
        : row?.name;

    const info: ClientInfo = {
      clientId: session.deviceId,
      status: session.activeRequest ? 'busy' : 'idle',
      connectedAt: new Date(session.connectedAt).toISOString(),
      lastHeartbeatAt: new Date(session.lastHeartbeatAt).toISOString(),
      debuggerAttached: session.debuggerAttached,
      attachedTabId: session.attachedTabId,
      activeRequestId: session.activeRequest?.id ?? null,
    };
    if (profileName) {
      info.profileName = profileName;
    }
    if (session.attachedTabUrl) {
      info.currentUrl = session.attachedTabUrl;
    }
    if (session.attachedTabTitle) {
      info.currentTitle = session.attachedTabTitle;
    }
    return info;
  }

  private safeSend(socket: ClientSocket, payload: unknown): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(payload));
    } catch {
      // Socket close/error handler will clean up the session.
    }
  }
}
