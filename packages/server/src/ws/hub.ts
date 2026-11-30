import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { RawData } from 'ws';
import type { FastifyBaseLogger } from 'fastify';
import {
  ACTIVITY_CATEGORIES,
  ACTIVITY_LEVELS,
  ACTIVITY_STATUSES,
  WsAuthSchema,
} from '../../../shared/src/index.ts';
import type { ActivityLogStore } from '../db/activity-log.ts';
import type { DeviceManager } from './device-manager.ts';

export interface WebSocketHubOptions {
  server: HttpServer;
  deviceManager: DeviceManager;
  activityLog?: ActivityLogStore;
  logger: FastifyBaseLogger;
  wsPath?: string;
  authTimeoutMs?: number;
  isShuttingDown?: () => boolean;
}

export interface WebSocketHubHandle {
  wss: WebSocketServer;
  closeForShutdown: () => Promise<void>;
  close: () => Promise<void>;
}

function rejectUpgrade(socket: Duplex, statusLine: string, body: string): void {
  try {
    socket.write(
      `HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  } catch {
    // Ignore write errors on already-closed socket.
  }
  socket.destroy();
}

function rawDataToString(rawData: RawData): string {
  if (typeof rawData === 'string') return rawData;
  if (Buffer.isBuffer(rawData)) return rawData.toString('utf8');
  if (Array.isArray(rawData)) return Buffer.concat(rawData).toString('utf8');
  return Buffer.from(rawData).toString('utf8');
}

function extractRemoteIp(request: IncomingMessage): string | undefined {
  const forwarded = request.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0]?.trim();
  }
  return request.socket.remoteAddress;
}

export function attachWebSocketHub(options: WebSocketHubOptions): WebSocketHubHandle {
  const {
    server,
    deviceManager,
    activityLog,
    logger,
    wsPath = '/ws',
    authTimeoutMs = 5_000,
    isShuttingDown = () => false,
  } = options;

  const wss = new WebSocketServer({ noServer: true });
  const pendingAuthSockets = new Set<WebSocket>();

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(request.url ?? '/', 'http://localhost');
    } catch {
      rejectUpgrade(socket, '400 Bad Request', 'Malformed URL');
      return;
    }

    if (parsedUrl.pathname !== wsPath) {
      rejectUpgrade(socket, '404 Not Found', 'Not Found');
      return;
    }

    if (isShuttingDown()) {
      rejectUpgrade(socket, '503 Service Unavailable', 'Server is shutting down');
      return;
    }

    // Security requirement: NEVER allow pairing tokens in WS URL query strings.
    if (parsedUrl.searchParams.has('token')) {
      const remoteIp = extractRemoteIp(request);
      logger.warn(
        { pathname: parsedUrl.pathname },
        'Rejected WebSocket upgrade: pairing token must not be passed in URL query string',
      );
      activityLog?.record({
        level: ACTIVITY_LEVELS.WARN,
        category: ACTIVITY_CATEGORIES.AUTH,
        action: 'ws_auth_rejected',
        status: ACTIVITY_STATUSES.ERROR,
        summary: 'Rejected WS upgrade: pairing token passed in URL query string',
        details: { reason: 'token_in_query_string', remoteIp },
      });
      rejectUpgrade(
        socket,
        '400 Bad Request',
        'Pairing token must not be passed in URL query string; send an auth frame after connecting',
      );
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws: WebSocket) => {
      pendingAuthSockets.add(ws);
      let authenticatedDeviceId: string | null = null;
      const remoteIp = extractRemoteIp(request);
      const userAgent = request.headers['user-agent'];

      const authTimer = setTimeout(() => {
        if (authenticatedDeviceId === null && ws.readyState === WebSocket.OPEN) {
          logger.warn({ remoteIp }, 'Closing unauthenticated WebSocket after auth timeout');
          activityLog?.record({
            level: ACTIVITY_LEVELS.WARN,
            category: ACTIVITY_CATEGORIES.AUTH,
            action: 'ws_auth_rejected',
            status: ACTIVITY_STATUSES.ERROR,
            summary: 'Closed unauthenticated WS connection after auth timeout (4001)',
            details: { reason: 'auth_timeout', remoteIp },
          });
          ws.close(4001, 'Authentication timeout');
        }
      }, authTimeoutMs);

      const clearAuthState = (): void => {
        clearTimeout(authTimer);
        pendingAuthSockets.delete(ws);
      };

      ws.on('message', (data) => {
        if (authenticatedDeviceId === null) {
          clearAuthState();

          let parsed: unknown;
          try {
            parsed = JSON.parse(rawDataToString(data));
          } catch {
            activityLog?.record({
              level: ACTIVITY_LEVELS.WARN,
              category: ACTIVITY_CATEGORIES.AUTH,
              action: 'ws_auth_rejected',
              status: ACTIVITY_STATUSES.ERROR,
              summary: 'Rejected WS auth: malformed JSON frame (4001)',
              details: { reason: 'malformed_json', remoteIp },
            });
            ws.close(4001, 'Invalid auth frame');
            return;
          }

          const authFrame = WsAuthSchema.safeParse(parsed);
          if (!authFrame.success) {
            activityLog?.record({
              level: ACTIVITY_LEVELS.WARN,
              category: ACTIVITY_CATEGORIES.AUTH,
              action: 'ws_auth_rejected',
              status: ACTIVITY_STATUSES.ERROR,
              summary: 'Rejected WS auth: invalid auth frame schema (4001)',
              details: { reason: 'invalid_auth_frame', remoteIp },
            });
            ws.close(4001, 'Invalid auth frame');
            return;
          }

          if (isShuttingDown()) {
            ws.close(1001, 'Server restart');
            return;
          }

          const device = deviceManager.authenticateToken(authFrame.data.token);
          if (!device) {
            logger.warn({ remoteIp }, 'Rejected WebSocket auth: invalid or revoked pairing token');
            activityLog?.record({
              level: ACTIVITY_LEVELS.WARN,
              category: ACTIVITY_CATEGORIES.AUTH,
              action: 'ws_auth_rejected',
              status: ACTIVITY_STATUSES.ERROR,
              summary: 'Rejected WS auth: invalid or revoked pairing token (4001)',
              details: { reason: 'invalid_or_revoked_token', remoteIp },
            });
            ws.close(4001, 'Invalid or revoked pairing token');
            return;
          }

          authenticatedDeviceId = device.id;
          deviceManager.registerSession(device.id, ws, {
            ...authFrame.data.meta,
            userAgent: authFrame.data.meta?.userAgent ?? userAgent,
            lastIp: remoteIp,
          });

          logger.info(
            { deviceId: device.id, name: device.name, status: device.status },
            'Device authenticated over WebSocket',
          );

          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'auth_ok',
                deviceId: device.id,
                name: device.name,
                status: device.status,
              }),
            );
          }
          return;
        }

        deviceManager.handleMessage(authenticatedDeviceId, ws, data);
      });

      ws.on('close', (code) => {
        clearAuthState();
        if (authenticatedDeviceId !== null) {
          deviceManager.unregisterSession(authenticatedDeviceId, ws);
          logger.info({ deviceId: authenticatedDeviceId, code }, 'Device disconnected');
        }
      });

      ws.on('error', (err) => {
        clearAuthState();
        logger.warn(
          { deviceId: authenticatedDeviceId, err: err.message },
          'Device WebSocket error',
        );
        if (authenticatedDeviceId !== null) {
          deviceManager.unregisterSession(authenticatedDeviceId, ws);
        }
      });
    });
  };

  server.on('upgrade', onUpgrade);

  const closeForShutdown = async (): Promise<void> => {
    server.off('upgrade', onUpgrade);

    for (const pendingWs of Array.from(pendingAuthSockets)) {
      try {
        pendingWs.close(1001, 'Server restart');
      } catch {
        // Ignore close errors.
      }
    }
    pendingAuthSockets.clear();

    deviceManager.closeAllForShutdown(1001, 'Server restart');

    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
  };

  return {
    wss,
    closeForShutdown,
    close: closeForShutdown,
  };
}
