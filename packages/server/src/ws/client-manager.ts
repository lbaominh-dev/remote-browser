import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import type { RawData } from 'ws';
import {
  ACTION_PARAM_SCHEMAS,
  ERROR_CODES,
  PlatformError,
  RPC_ACTIONS,
  RpcResponseSchema,
  WsControlMessageSchema,
} from '../../../shared/src/index.ts';
import type {
  ClickParamsInput,
  ClientInfo,
  ClientMetadata,
  ClientStatus,
  NavigateParamsInput,
  PressKeyParamsInput,
  RpcAction,
  ScreenshotParamsInput,
  ScrollParamsInput,
  SnapshotParamsInput,
  SnapshotResult,
  TypeParamsInput,
} from '../../../shared/src/index.ts';

export interface ClientSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
}

export interface SendCommandOptions {
  timeoutMs?: number;
  failIfBusy?: boolean;
  workflowOwner?: symbol;
}

export interface ClientManagerOptions {
  defaultTimeoutMs?: number;
  heartbeatTimeoutMs?: number;
  maxQueueSize?: number;
}

interface PendingRequest {
  id: string;
  action: RpcAction;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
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

interface ClientSession {
  clientId: string;
  socket: ClientSocket;
  profileName?: string;
  userAgent?: string;
  extensionVersion?: string;
  connectedAt: number;
  lastHeartbeatAt: number;
  debuggerAttached: boolean;
  attachedTabId: number | null;
  currentUrl?: string;
  currentTitle?: string;
  status: ClientStatus;
  activeRequest: PendingRequest | null;
  queue: QueuedCommand[];
}

export interface ScreenshotResult {
  format: 'png' | 'jpeg' | 'webp';
  data: string;
}

function rawDataToString(rawData: RawData | string): string {
  if (typeof rawData === 'string') return rawData;
  if (Buffer.isBuffer(rawData)) return rawData.toString('utf8');
  if (Array.isArray(rawData)) return Buffer.concat(rawData).toString('utf8');
  return Buffer.from(rawData).toString('utf8');
}

export class ClientManager {
  private readonly sessions = new Map<string, ClientSession>();
  private readonly defaultTimeoutMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly maxQueueSize: number;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ClientManagerOptions = {}) {
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 65_000;
    this.maxQueueSize = options.maxQueueSize ?? 50;
  }

  registerClient(
    clientId: string,
    socket: ClientSocket,
    initialMetadata?: ClientMetadata,
  ): void {
    const existing = this.sessions.get(clientId);
    if (existing) {
      this.sessions.delete(clientId);
      this.rejectSessionWork(
        existing,
        new PlatformError(
          ERROR_CODES.CLIENT_OFFLINE,
          `Client "${clientId}" replaced by a new connection`,
        ),
      );
      try {
        existing.socket.close(4002, 'Replaced by new connection');
      } catch {
        // Ignore close errors on stale socket.
      }
    }

    const now = Date.now();
    const session: ClientSession = {
      clientId,
      socket,
      connectedAt: now,
      lastHeartbeatAt: now,
      debuggerAttached: Boolean(initialMetadata?.debuggerAttached),
      attachedTabId: initialMetadata?.attachedTabId ?? null,
      status: 'idle',
      activeRequest: null,
      queue: [],
    };
    this.applyMetadata(session, initialMetadata);
    this.sessions.set(clientId, session);
  }

  unregisterClient(clientId: string, socket: ClientSocket): void {
    const session = this.sessions.get(clientId);
    if (!session || session.socket !== socket) {
      return;
    }
    this.sessions.delete(clientId);
    this.rejectSessionWork(
      session,
      new PlatformError(ERROR_CODES.CLIENT_OFFLINE, `Client "${clientId}" disconnected`),
    );
  }

  handleMessage(clientId: string, socket: ClientSocket, rawData: RawData | string): void {
    const session = this.sessions.get(clientId);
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
          this.safeSend(session.socket, { type: 'pong', ts: control.data.ts });
          break;
        }
        case 'pong': {
          // Heartbeat timestamp already updated.
          break;
        }
        case 'hello': {
          this.applyMetadata(session, control.data.metadata);
          break;
        }
        case 'status': {
          session.attachedTabId = control.data.attachedTabId;
          session.debuggerAttached = control.data.debuggerAttached;
          if (control.data.url !== undefined) {
            session.currentUrl = control.data.url;
          }
          if (control.data.title !== undefined) {
            session.currentTitle = control.data.title;
          }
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
      session.status = 'idle';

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

      this.drainQueue(session);
    }
  }

  async sendCommand(
    clientId: string,
    action: RpcAction,
    rawParams: unknown = {},
    options: SendCommandOptions = {},
  ): Promise<unknown> {
    const schema = ACTION_PARAM_SCHEMAS[action];
    const validatedParams = schema.parse(rawParams ?? {}) as Record<string, unknown>;

    const session = this.sessions.get(clientId);
    if (!session || session.socket.readyState !== WebSocket.OPEN) {
      throw new PlatformError(
        ERROR_CODES.CLIENT_OFFLINE,
        `Client "${clientId}" is offline or not connected`,
      );
    }

    if (session.activeRequest !== null) {
      if (options.failIfBusy) {
        throw new PlatformError(
          ERROR_CODES.CLIENT_BUSY,
          `Client "${clientId}" is busy executing request "${session.activeRequest.id}"`,
        );
      }
      if (session.queue.length >= this.maxQueueSize) {
        throw new PlatformError(
          ERROR_CODES.CLIENT_BUSY,
          `Client "${clientId}" command queue is full (max ${this.maxQueueSize})`,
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

    return new Promise<unknown>((resolve, reject) => {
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
  }

  listClients(): ClientInfo[] {
    const result: ClientInfo[] = [];
    for (const session of this.sessions.values()) {
      result.push(this.toClientInfo(session));
    }
    return result;
  }

  getClient(clientId: string): ClientInfo | undefined {
    const session = this.sessions.get(clientId);
    return session ? this.toClientInfo(session) : undefined;
  }

  async navigate(
    clientId: string,
    params: NavigateParamsInput,
    options?: SendCommandOptions,
  ): Promise<unknown> {
    return this.sendCommand(clientId, RPC_ACTIONS.NAVIGATE, params, options);
  }

  async snapshot(
    clientId: string,
    params: SnapshotParamsInput = {},
    options?: SendCommandOptions,
  ): Promise<SnapshotResult> {
    return (await this.sendCommand(
      clientId,
      RPC_ACTIONS.SNAPSHOT,
      params,
      options,
    )) as SnapshotResult;
  }

  async screenshot(
    clientId: string,
    params: ScreenshotParamsInput = {},
    options?: SendCommandOptions,
  ): Promise<ScreenshotResult> {
    return (await this.sendCommand(
      clientId,
      RPC_ACTIONS.SCREENSHOT,
      params,
      options,
    )) as ScreenshotResult;
  }

  async click(
    clientId: string,
    params: ClickParamsInput,
    options?: SendCommandOptions,
  ): Promise<unknown> {
    return this.sendCommand(clientId, RPC_ACTIONS.CLICK, params, options);
  }

  async type(
    clientId: string,
    params: TypeParamsInput,
    options?: SendCommandOptions,
  ): Promise<unknown> {
    return this.sendCommand(clientId, RPC_ACTIONS.TYPE, params, options);
  }

  async scroll(
    clientId: string,
    params: ScrollParamsInput = {},
    options?: SendCommandOptions,
  ): Promise<unknown> {
    return this.sendCommand(clientId, RPC_ACTIONS.SCROLL, params, options);
  }

  async pressKey(
    clientId: string,
    params: PressKeyParamsInput,
    options?: SendCommandOptions,
  ): Promise<unknown> {
    return this.sendCommand(clientId, RPC_ACTIONS.PRESS_KEY, params, options);
  }

  startStaleSweep(intervalMs = 15_000): void {
    if (this.sweepTimer !== null) {
      return;
    }
    this.sweepTimer = setInterval(() => {
      this.sweepStaleClients();
    }, intervalMs);
    this.sweepTimer.unref();
  }

  sweepStaleClients(now = Date.now()): string[] {
    const evicted: string[] = [];
    for (const [clientId, session] of this.sessions.entries()) {
      if (now - session.lastHeartbeatAt > this.heartbeatTimeoutMs) {
        evicted.push(clientId);
        this.unregisterClient(clientId, session.socket);
        try {
          session.socket.close(4000, 'Heartbeat timeout');
        } catch {
          // Ignore close errors.
        }
      }
    }
    return evicted;
  }

  closeAll(): void {
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }

    const entries = Array.from(this.sessions.entries());
    this.sessions.clear();
    for (const [clientId, session] of entries) {
      this.rejectSessionWork(
        session,
        new PlatformError(ERROR_CODES.CLIENT_OFFLINE, `Server shutting down (client "${clientId}")`),
      );
      try {
        session.socket.close(1001, 'Server shutting down');
      } catch {
        // Ignore close errors.
      }
    }
  }

  private drainQueue(session: ClientSession): void {
    while (session.activeRequest === null && session.queue.length > 0) {
      const current = this.sessions.get(session.clientId);
      if (current !== session || session.socket.readyState !== WebSocket.OPEN) {
        this.rejectSessionWork(
          session,
          new PlatformError(
            ERROR_CODES.CLIENT_OFFLINE,
            `Client "${session.clientId}" is no longer connected`,
          ),
        );
        return;
      }

      const next = session.queue.shift();
      if (!next) return;

      session.status = 'busy';
      const timer = setTimeout(() => {
        if (session.activeRequest?.id !== next.id) {
          return;
        }
        session.activeRequest = null;
        session.status = 'idle';
        next.reject(
          new PlatformError(
            ERROR_CODES.TIMEOUT,
            `Command "${next.action}" timed out after ${next.timeoutMs}ms on client "${session.clientId}"`,
          ),
        );
        this.drainQueue(session);
      }, next.timeoutMs);

      session.activeRequest = {
        id: next.id,
        action: next.action,
        resolve: next.resolve,
        reject: next.reject,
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
        session.status = 'idle';
        next.reject(
          new PlatformError(
            ERROR_CODES.CLIENT_OFFLINE,
            `Failed to send command to client "${session.clientId}": ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    }
  }

  private rejectSessionWork(session: ClientSession, error: PlatformError): void {
    if (session.activeRequest) {
      clearTimeout(session.activeRequest.timer);
      const active = session.activeRequest;
      session.activeRequest = null;
      session.status = 'idle';
      active.reject(error);
    }

    if (session.queue.length > 0) {
      const queued = session.queue.splice(0, session.queue.length);
      for (const item of queued) {
        item.reject(error);
      }
    }
  }

  private applyMetadata(session: ClientSession, metadata?: ClientMetadata): void {
    if (!metadata) return;
    if (metadata.profileName !== undefined) {
      session.profileName = metadata.profileName;
    }
    if (metadata.userAgent !== undefined) {
      session.userAgent = metadata.userAgent;
    }
    if (metadata.extensionVersion !== undefined) {
      session.extensionVersion = metadata.extensionVersion;
    }
    if (metadata.attachedTabId !== undefined) {
      session.attachedTabId = metadata.attachedTabId;
    }
    if (metadata.debuggerAttached !== undefined) {
      session.debuggerAttached = metadata.debuggerAttached;
    }
    if (metadata.url !== undefined) {
      session.currentUrl = metadata.url;
    }
    if (metadata.title !== undefined) {
      session.currentTitle = metadata.title;
    }
  }

  private safeSend(socket: ClientSocket, payload: unknown): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(payload));
    } catch {
      // Socket close/error handler will clean up the session.
    }
  }

  private toClientInfo(session: ClientSession): ClientInfo {
    const info: ClientInfo = {
      clientId: session.clientId,
      status: session.status,
      connectedAt: new Date(session.connectedAt).toISOString(),
      lastHeartbeatAt: new Date(session.lastHeartbeatAt).toISOString(),
      debuggerAttached: session.debuggerAttached,
      attachedTabId: session.attachedTabId,
      activeRequestId: session.activeRequest?.id ?? null,
    };
    if (session.profileName !== undefined) {
      info.profileName = session.profileName;
    }
    if (session.currentUrl !== undefined) {
      info.currentUrl = session.currentUrl;
    }
    if (session.currentTitle !== undefined) {
      info.currentTitle = session.currentTitle;
    }
    return info;
  }
}
