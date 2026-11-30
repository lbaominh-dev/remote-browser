import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import {
  ERROR_CODES,
  ListActivityLogsQuerySchema,
  ListDevicesQuerySchema,
  RPC_ACTIONS,
  isPlatformError,
} from '../../../shared/src/index.ts';
import type {
  CreateDeviceInputRaw,
  ErrorCode,
  ListActivityLogsQueryInput,
  RpcAction,
  UpdateDeviceInput,
  WorkflowOutput,
} from '../../../shared/src/index.ts';
import { extractBearerToken, timingSafeTokenEqual } from '../config.ts';
import type { ActivityLogStore } from '../db/activity-log.ts';
import { registerJobRoutes } from '../jobs/routes.ts';
import type { DeviceManager } from '../ws/device-manager.ts';
import type { WorkflowDefinitionStore } from '../workflows/definition-store.ts';
import type { WorkflowEngine } from '../workflows/index.ts';

export interface ApiRoutesOptions {
  deviceManager: DeviceManager;
  activityLog?: ActivityLogStore;
  workflowEngine?: WorkflowEngine;
  workflowDefinitions: WorkflowDefinitionStore;
  jobs: Omit<Parameters<typeof registerJobRoutes>[1], 'deviceManager' | 'handleError'>;
  screenshotsDir?: string;
  adminApiKey: string;
  startedAtMs?: number;
  isShuttingDown?: () => boolean;
  onRegisterSseClose?: (closeFn: () => void) => () => void;
}

const SAFE_SCREENSHOT_FILENAME_RE = /^[a-zA-Z0-9._-]+\.png$/;

const ERROR_HTTP_STATUS: Record<ErrorCode, number> = {
  [ERROR_CODES.CLIENT_OFFLINE]: 503,
  [ERROR_CODES.CLIENT_BUSY]: 429,
  [ERROR_CODES.DEBUGGER_DETACHED]: 409,
  [ERROR_CODES.ELEMENT_NOT_FOUND]: 404,
  [ERROR_CODES.TIMEOUT]: 504,
  [ERROR_CODES.CDP_ERROR]: 502,
};

function getWorkflowFailureStatus(output: WorkflowOutput): number {
  if (output.action_taken === 'halted_anomaly') {
    return 423;
  }
  const code = output.error?.code;
  if (code && code in ERROR_HTTP_STATUS) {
    return ERROR_HTTP_STATUS[code as ErrorCode];
  }
  return 422;
}

function handleRouteError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof ZodError) {
    return reply.code(400).send({
      ok: false,
      error: {
        code: 'INVALID_PARAMS',
        message: 'Invalid request parameters',
        details: err.issues,
      },
    });
  }

  if (isPlatformError(err)) {
    const status = ERROR_HTTP_STATUS[err.code] ?? 500;
    return reply.code(status).send({
      ok: false,
      error: err.toRpcError(),
    });
  }

  const msg = err instanceof Error ? err.message : 'Internal server error';
  if (msg.includes('UNIQUE constraint failed')) {
    return reply.code(409).send({
      ok: false,
      error: {
        code: 'CONFLICT',
        message: 'A device with that identifier already exists',
      },
    });
  }
  if (msg.startsWith('DEVICE_REVOKED_IMMUTABLE:')) {
    return reply.code(409).send({
      ok: false,
      error: {
        code: 'DEVICE_REVOKED',
        message: msg.replace('DEVICE_REVOKED_IMMUTABLE:', '').trim(),
      },
    });
  }

  return reply.code(500).send({
    ok: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: msg,
    },
  });
}

export async function registerApiRoutes(
  app: FastifyInstance,
  options: ApiRoutesOptions,
): Promise<void> {
  const {
    deviceManager,
    activityLog,
    workflowEngine,
    workflowDefinitions,
    screenshotsDir,
    adminApiKey,
    startedAtMs = Date.now(),
    isShuttingDown = () => false,
    onRegisterSseClose,
  } = options;

  app.get('/health', async (_request, reply) => {
    const shuttingDown = isShuttingDown();
    const payload = {
      ok: !shuttingDown,
      shuttingDown,
      clients: deviceManager.listClients().length,
      devices: deviceManager.listDevices().length,
      uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
    };
    return reply.code(shuttingDown ? 503 : 200).send(payload);
  });

  await app.register(async function apiScope(scopedApp) {
    scopedApp.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
      if (isShuttingDown()) {
        return reply.code(503).send({
          ok: false,
          error: {
            code: 'SERVER_SHUTTING_DOWN',
            message: 'Server is shutting down',
          },
        });
      }

      const token = extractBearerToken(request.headers.authorization);
      if (!timingSafeTokenEqual(token, adminApiKey)) {
        return reply.code(401).send({
          ok: false,
          error: {
            code: 'UNAUTHORIZED',
            message: 'Missing or invalid Bearer token',
          },
        });
      }
    });

    registerJobRoutes(scopedApp, { ...options.jobs, deviceManager, handleError: handleRouteError });

    // --- Device Management Endpoints ---

    scopedApp.post('/api/devices', async (request, reply) => {
      try {
        const result = deviceManager.createDevice(
          (request.body ?? {}) as CreateDeviceInputRaw,
        );
        return reply.code(201).send({
          ok: true,
          data: result,
        });
      } catch (err) {
        return handleRouteError(reply, err);
      }
    });

    scopedApp.get('/api/devices', async (request, reply) => {
      try {
        const query = ListDevicesQuerySchema.parse(request.query ?? {});
        return reply.send({
          ok: true,
          data: deviceManager.listDevices(query),
        });
      } catch (err) {
        return handleRouteError(reply, err);
      }
    });

    scopedApp.patch<{ Params: { id: string } }>('/api/devices/:id', async (request, reply) => {
      try {
        const updated = deviceManager.updateDevice(
          request.params.id,
          (request.body ?? {}) as UpdateDeviceInput,
        );
        if (!updated) {
          return reply.code(404).send({
            ok: false,
            error: {
              code: 'NOT_FOUND',
              message: `Device "${request.params.id}" not found`,
            },
          });
        }
        return reply.send({ ok: true, data: updated });
      } catch (err) {
        return handleRouteError(reply, err);
      }
    });

    scopedApp.post<{ Params: { id: string } }>(
      '/api/devices/:id/rotate-token',
      async (request, reply) => {
        try {
          const result = deviceManager.rotateToken(request.params.id);
          if (!result) {
            return reply.code(404).send({
              ok: false,
              error: {
                code: 'NOT_FOUND',
                message: `Device "${request.params.id}" not found`,
              },
            });
          }
          return reply.send({ ok: true, data: result });
        } catch (err) {
          return handleRouteError(reply, err);
        }
      },
    );

    scopedApp.post<{ Params: { id: string } }>(
      '/api/devices/:id/revoke',
      async (request, reply) => {
        try {
          const updated = deviceManager.revokeDevice(request.params.id);
          if (!updated) {
            return reply.code(404).send({
              ok: false,
              error: {
                code: 'NOT_FOUND',
                message: `Device "${request.params.id}" not found`,
              },
            });
          }
          return reply.send({ ok: true, data: updated });
        } catch (err) {
          return handleRouteError(reply, err);
        }
      },
    );

    scopedApp.delete<{ Params: { id: string } }>('/api/devices/:id', async (request, reply) => {
      try {
        const deleted = deviceManager.deleteDevice(request.params.id);
        if (!deleted) {
          return reply.code(404).send({
            ok: false,
            error: {
              code: 'NOT_FOUND',
              message: `Device "${request.params.id}" not found`,
            },
          });
        }
        return reply.send({ ok: true, data: { deleted: true, id: request.params.id } });
      } catch (err) {
        return handleRouteError(reply, err);
      }
    });

    // --- Activity Logs & SSE Stream ---

    if (activityLog) {
      scopedApp.get('/api/logs', async (request, reply) => {
        try {
          const query = ListActivityLogsQuerySchema.parse(
            (request.query ?? {}) as ListActivityLogsQueryInput,
          );
          return reply.send({
            ok: true,
            data: activityLog.list(query),
          });
        } catch (err) {
          return handleRouteError(reply, err);
        }
      });

      scopedApp.get('/api/logs/stream', async (request, reply) => {
        reply.hijack();
        const res = reply.raw;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write(': connected\n\n');

        let closed = false;
        let unregisterShutdown: (() => void) | null = null;

        const unsubscribe = activityLog.subscribe((record) => {
          if (closed || res.writableEnded) return;
          try {
            res.write(`id: ${record.id}\nevent: activity\ndata: ${JSON.stringify(record)}\n\n`);
          } catch {
            cleanup();
          }
        });

        const keepalive = setInterval(() => {
          if (closed || res.writableEnded) return;
          try {
            res.write(': keepalive\n\n');
          } catch {
            cleanup();
          }
        }, 20_000);
        keepalive.unref();

        const cleanup = (): void => {
          if (closed) return;
          closed = true;
          clearInterval(keepalive);
          unsubscribe();
          if (unregisterShutdown) {
            unregisterShutdown();
            unregisterShutdown = null;
          }
          if (!res.writableEnded) {
            try {
              res.end();
            } catch {
              // Ignore stream end errors.
            }
          }
        };

        if (onRegisterSseClose) {
          unregisterShutdown = onRegisterSseClose(cleanup);
        }

        request.raw.once('close', cleanup);
        res.once('close', cleanup);
      });
    }

    // --- Debug Screenshot Viewer ---

    if (screenshotsDir) {
      scopedApp.get<{ Params: { filename: string } }>(
        '/api/screenshots/:filename',
        async (request, reply) => {
          const { filename } = request.params;
          if (
            !filename ||
            path.basename(filename) !== filename ||
            !SAFE_SCREENSHOT_FILENAME_RE.test(filename)
          ) {
            return reply.code(400).send({
              ok: false,
              error: {
                code: 'INVALID_FILENAME',
                message: 'Invalid screenshot filename',
              },
            });
          }

          const fullPath = path.resolve(screenshotsDir, filename);
          const resolvedDir = path.resolve(screenshotsDir);
          if (!fullPath.startsWith(`${resolvedDir}${path.sep}`)) {
            return reply.code(400).send({
              ok: false,
              error: {
                code: 'INVALID_FILENAME',
                message: 'Invalid screenshot path',
              },
            });
          }

          try {
            const buffer = await readFile(fullPath);
            return reply
              .header('Content-Type', 'image/png')
              .header('Cache-Control', 'private, max-age=60')
              .send(buffer);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === 'ENOENT') {
              return reply.code(404).send({
                ok: false,
                error: {
                  code: 'NOT_FOUND',
                  message: `Screenshot "${filename}" not found`,
                },
              });
            }
            return handleRouteError(reply, err);
          }
        },
      );
    }

    // --- Phase 1 & 2 Client + Workflow Endpoints ---

    scopedApp.get('/api/clients', async () => {
      return {
        ok: true,
        data: deviceManager.listClients(),
      };
    });

    scopedApp.get('/api/workflows', async () => ({ ok: true, data: workflowDefinitions.list() }));

    scopedApp.post('/api/workflows', async (request, reply) => {
      try {
        const definition = workflowDefinitions.create(request.body);
        return reply.code(201).send({ ok: true, data: definition });
      } catch (err) {
        return handleRouteError(reply, err);
      }
    });

    if (workflowEngine) {
      scopedApp.get('/api/clients/flagged', async () => {
        return {
          ok: true,
          data: workflowEngine.getFlaggedClients(),
        };
      });

      scopedApp.post<{ Params: { id: string } }>(
        '/api/clients/:id/clear-flag',
        async (request) => {
          const cleared = workflowEngine.clearClientFlag(request.params.id);
          return {
            ok: true,
            data: {
              client_id: request.params.id,
              cleared,
            },
          };
        },
      );

      scopedApp.post('/api/workflows/run', async (request, reply) => {
        try {
          const output = await workflowEngine.run(request.body ?? {});
          if (output.ok) {
            return reply.code(200).send(output);
          }
          return reply.code(getWorkflowFailureStatus(output)).send(output);
        } catch (err) {
          return handleRouteError(reply, err);
        }
      });
    }

    const registerActionRoute = (routePath: string, action: RpcAction): void => {
      scopedApp.post<{ Params: { id: string } }>(routePath, async (request, reply) => {
        try {
          const data = await deviceManager.sendCommand(
            request.params.id,
            action,
            request.body ?? {},
          );
          return reply.send({ ok: true, data });
        } catch (err) {
          return handleRouteError(reply, err);
        }
      });
    };

    registerActionRoute('/api/clients/:id/navigate', RPC_ACTIONS.NAVIGATE);
    registerActionRoute('/api/clients/:id/snapshot', RPC_ACTIONS.SNAPSHOT);
    registerActionRoute('/api/clients/:id/click', RPC_ACTIONS.CLICK);
    registerActionRoute('/api/clients/:id/type', RPC_ACTIONS.TYPE);
    registerActionRoute('/api/clients/:id/scroll', RPC_ACTIONS.SCROLL);
    registerActionRoute('/api/clients/:id/press-key', RPC_ACTIONS.PRESS_KEY);
    registerActionRoute('/api/clients/:id/screenshot', RPC_ACTIONS.SCREENSHOT);
  });
}
