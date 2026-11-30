import path from 'node:path';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { ACTIVITY_CATEGORIES } from '../../shared/src/index.ts';
import { loadConfig } from './config.ts';
import type { ServerConfig } from './config.ts';
import { registerApiRoutes } from './api/routes.ts';
import { ActivityLogStore } from './db/activity-log.ts';
import { openHubDatabase } from './db/database.ts';
import type { HubDatabase } from './db/database.ts';
import { JobStore } from './jobs/job-store.ts';
import type { RecoverStuckJobsResult } from './jobs/job-store.ts';
import { PostTemplateStore } from './jobs/post-template-store.ts';
import { JobScheduler } from './jobs/scheduler.ts';
import { registerMcpRoutes } from './mcp/server.ts';
import { registerUiRoutes } from './ui/routes.ts';
import { DeviceManager } from './ws/device-manager.ts';
import { attachWebSocketHub } from './ws/hub.ts';
import { WorkflowDefinitionStore } from './workflows/definition-store.ts';
import { WorkflowEngine } from './workflows/index.ts';

export interface CreateServerOptions {
  config?: Partial<ServerConfig>;
  logger?: boolean;
  startZombieSweep?: boolean;
  startScheduler?: boolean;
  workflowSleep?: (ms: number) => Promise<void>;
  workflowRetryDelayMs?: number;
}

export interface PlatformServer {
  app: FastifyInstance;
  config: ServerConfig;
  db: HubDatabase;
  activityLog: ActivityLogStore;
  deviceManager: DeviceManager;
  jobStore: JobStore;
  jobScheduler: JobScheduler;
  workflowEngine: WorkflowEngine;
  recoverySummary: RecoverStuckJobsResult;
  isShuttingDown: () => boolean;
  start: () => Promise<{ address: string; port: number }>;
  shutdown: () => Promise<void>;
  close: () => Promise<void>;
}

export async function createServer(
  options: CreateServerOptions = {},
): Promise<PlatformServer> {
  const config = loadConfig(options.config);
  const startedAtMs = Date.now();
  const screenshotsDir = path.join(config.dataDir, 'screenshots');
  let shuttingDown = false;
  let shutdownPromise: Promise<void> | null = null;
  const activeSseClosers = new Set<() => void>();

  const app = Fastify({
    logger:
      options.logger === false
        ? false
        : {
            level: config.logLevel,
          },
    bodyLimit: 10 * 1024 * 1024, // 10 MiB to accommodate large snapshots/screenshots
  });

  const db = openHubDatabase(config.dbPath);
  const activityLog = new ActivityLogStore(db);
  const jobStore = new JobStore(db);
  const postTemplates = new PostTemplateStore(db);
  const workflowDefinitions = new WorkflowDefinitionStore(db);
  const recoverySummary = jobStore.recoverStuckJobs();

  activityLog.record({
    category: ACTIVITY_CATEGORIES.SYSTEM,
    action: 'server_boot',
    summary: `Server initialized (requeued=${recoverySummary.requeued}, failedSubmitting=${recoverySummary.failedSubmitting})`,
    details: {
      requeued: recoverySummary.requeued,
      failedSubmitting: recoverySummary.failedSubmitting,
    },
  });

  const deviceManager = new DeviceManager({
    db,
    activityLog,
    defaultTimeoutMs: config.commandTimeoutMs,
    zombieStaleMs: config.zombieStaleMs,
  });

  const workflowEngine = new WorkflowEngine({
    clientManager: deviceManager,
    activityLog,
    screenshotsDir,
    sleep: options.workflowSleep,
    retryDelayMs: options.workflowRetryDelayMs,
  });

  const jobScheduler = new JobScheduler({
    jobStore,
    deviceManager,
    workflowEngine,
    startupGraceMs: config.startupGraceMs,
    onError: (err) => app.log.error({ err }, 'Job scheduler failed'),
  });

  if (options.startZombieSweep !== false) {
    deviceManager.startZombieSweep(config.zombieSweepIntervalMs);
  }

  const wsHub = attachWebSocketHub({
    server: app.server,
    deviceManager,
    activityLog,
    logger: app.log,
    authTimeoutMs: config.wsAuthTimeoutMs,
    isShuttingDown: () => shuttingDown,
  });

  await registerUiRoutes(app);

  await registerApiRoutes(app, {
    deviceManager,
    activityLog,
    workflowEngine,
    workflowDefinitions,
    jobs: { postTemplates, jobStore, jobScheduler },
    screenshotsDir,
    adminApiKey: config.adminApiKey,
    startedAtMs,
    isShuttingDown: () => shuttingDown,
    onRegisterSseClose: (closeFn) => {
      activeSseClosers.add(closeFn);
      return () => {
        activeSseClosers.delete(closeFn);
      };
    },
  });

  await registerMcpRoutes(app, {
    deviceManager,
    workflowEngine,
    workflowDefinitions,
    adminApiKey: config.adminApiKey,
    isShuttingDown: () => shuttingDown,
  });

  const shutdown = (): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      shuttingDown = true;
      jobScheduler.stop();
      await deviceManager.drainInFlight(config.shutdownDrainTimeoutMs);

      activityLog.record({
        category: ACTIVITY_CATEGORIES.SYSTEM,
        action: 'server_shutdown',
        summary: 'Server shutting down gracefully',
      });

      for (const closeSse of Array.from(activeSseClosers)) {
        try {
          closeSse();
        } catch {
          // Ignore SSE close errors.
        }
      }
      activeSseClosers.clear();
      activityLog.clearSubscribers();

      await wsHub.closeForShutdown();
      await app.close();
      db.close();
    })();
    return shutdownPromise;
  };

  return {
    app,
    config,
    db,
    activityLog,
    deviceManager,
    jobStore,
    jobScheduler,
    workflowEngine,
    recoverySummary,
    isShuttingDown: () => shuttingDown,
    start: async () => {
      const address = await app.listen({
        host: config.host,
        port: config.port,
      });
      if (options.startScheduler !== false) {
        jobScheduler.start();
      }
      const addr = app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : config.port;
      return { address, port };
    },
    shutdown,
    close: shutdown,
  };
}
