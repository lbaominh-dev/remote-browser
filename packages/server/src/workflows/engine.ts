import path from 'node:path';
import {
  ACTIVITY_CATEGORIES,
  ACTIVITY_LEVELS,
  ACTIVITY_STATUSES,
  ERROR_CODES,
  PlatformError,
  WORKFLOW_NAMES,
  WorkflowInputSchema,
  WorkflowOutputSchema,
  isPlatformError,
} from '../../../shared/src/index.ts';
import type {
  ClientAnomalyFlag,
  JobStage,
  WorkflowInput,
  WorkflowOutput,
} from '../../../shared/src/index.ts';
import type { ActivityLogStore } from '../db/activity-log.ts';
import { DeviceManager } from '../ws/device-manager.ts';
import { AccountAnomalyError } from './anomaly.ts';
import { captureDebugScreenshot } from './debug-capture.ts';
import {
  commentOnPost,
  createPost,
  fbSearchAndComment,
  searchPosts,
  warmupFeed,
} from './facebook.ts';
import type { BrowserCommandExecutor, WorkflowRuntimeContext } from './facebook.ts';

export interface WorkflowEngineOptions {
  clientManager: BrowserCommandExecutor;
  activityLog?: ActivityLogStore;
  screenshotsDir: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  retryDelayMs?: number;
}

export interface WorkflowRunOptions {
  onStageChange?: (stage: JobStage) => void;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export class WorkflowEngine {
  private readonly clientManager: BrowserCommandExecutor;
  private readonly deviceManager: DeviceManager | null;
  private readonly activityLog: ActivityLogStore | null;
  private readonly screenshotsDir: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly retryDelayMs: number;
  private readonly fallbackFlaggedClients = new Map<string, ClientAnomalyFlag>();
  private readonly activeClients = new Set<string>();

  constructor(options: WorkflowEngineOptions) {
    this.clientManager = options.clientManager;
    this.deviceManager =
      options.clientManager instanceof DeviceManager ? options.clientManager : null;
    this.activityLog = options.activityLog ?? null;
    this.screenshotsDir = options.screenshotsDir;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => Date.now());
    this.retryDelayMs = options.retryDelayMs ?? 400;
  }

  isClientFlagged(clientId: string): boolean {
    if (this.deviceManager) {
      return this.deviceManager.isDeviceFlagged(clientId);
    }
    return this.fallbackFlaggedClients.has(clientId);
  }

  getFlaggedClients(): ClientAnomalyFlag[] {
    if (this.deviceManager) {
      return this.deviceManager.getFlaggedDevices();
    }
    return Array.from(this.fallbackFlaggedClients.values());
  }

  clearClientFlag(clientId: string): boolean {
    if (this.deviceManager) {
      return this.deviceManager.clearDeviceFlag(clientId);
    }
    return this.fallbackFlaggedClients.delete(clientId);
  }

  async run(rawInput: unknown, runOptions: WorkflowRunOptions = {}): Promise<WorkflowOutput> {
    const parsed: WorkflowInput = WorkflowInputSchema.parse(rawInput);
    const { client_id: clientId, workflow } = parsed;

    const existingFlag = this.deviceManager
      ? this.deviceManager.getDeviceFlag(clientId)
      : (this.fallbackFlaggedClients.get(clientId) ?? null);

    if (existingFlag) {
      const blockedOutput = WorkflowOutputSchema.parse({
        ok: false,
        client_id: clientId,
        workflow,
        post_url: null,
        post_excerpt: null,
        action_taken: 'halted_anomaly',
        executed_at: new Date(this.now()).toISOString(),
        debug_screenshot: existingFlag.debug_screenshot,
        error: {
          code: existingFlag.type,
          message: `Client "${clientId}" is flagged for manual review (clear flag to resume): ${existingFlag.reason}`,
        },
        anomaly: {
          type: existingFlag.type,
          reason: existingFlag.reason,
          flagged_for_review: true,
        },
      });
      this.recordWorkflowActivity(parsed, blockedOutput, 0);
      return blockedOutput;
    }

    if (this.activeClients.has(clientId)) {
      return this.handleExecutionError(parsed, new PlatformError(
        ERROR_CODES.CLIENT_BUSY, `Client "${clientId}" is already running a workflow`,
      ), this.clientManager);
    }
    let reservation: ReturnType<DeviceManager['acquireWorkflow']> | undefined;
    try {
      reservation = this.deviceManager?.acquireWorkflow(clientId);
    } catch (err) {
      return this.handleExecutionError(parsed, err, this.clientManager);
    }
    this.activeClients.add(clientId);
    const commands = this.clientManager;
    const options = reservation && { workflowOwner: reservation.owner };
    const clientManager: BrowserCommandExecutor = options ? {
      navigate: (id, params) => commands.navigate(id, params, options),
      snapshot: (id, params) => commands.snapshot(id, params, options),
      screenshot: (id, params) => commands.screenshot(id, params, options),
      click: (id, params) => commands.click(id, params, options),
      type: (id, params) => commands.type(id, params, options),
      scroll: (id, params) => commands.scroll(id, params, options),
      pressKey: (id, params) => commands.pressKey(id, params, options),
    } : commands;
    const startedAt = this.now();
    const ctx: WorkflowRuntimeContext = {
      clientManager,
      clientId,
      sleep: this.sleep,
      now: this.now,
      retryDelayMs: this.retryDelayMs,
      onStageChange: runOptions.onStageChange,
    };

    try {
      const output = WorkflowOutputSchema.parse(await this.executeWorkflow(ctx, parsed));
      this.recordWorkflowActivity(parsed, output, this.now() - startedAt);
      return output;
    } catch (err) {
      const output = await this.handleExecutionError(parsed, err, clientManager);
      this.recordWorkflowActivity(parsed, output, this.now() - startedAt);
      return output;
    } finally {
      this.activeClients.delete(clientId);
      reservation?.release();
    }
  }

  private recordWorkflowActivity(
    parsed: WorkflowInput,
    output: WorkflowOutput,
    durationMs: number,
  ): void {
    if (!this.activityLog) return;
    const isHalted = output.action_taken === 'halted_anomaly';
    const level = output.ok
      ? ACTIVITY_LEVELS.INFO
      : isHalted
        ? ACTIVITY_LEVELS.WARN
        : ACTIVITY_LEVELS.ERROR;
    const status = output.ok
      ? ACTIVITY_STATUSES.OK
      : isHalted
        ? ACTIVITY_STATUSES.HALTED
        : ACTIVITY_STATUSES.ERROR;

    const summary = output.ok
      ? `${parsed.workflow} completed (${output.action_taken})${output.post_url ? ` on ${output.post_url}` : ''}`
      : isHalted
        ? `${parsed.workflow} halted (${output.anomaly?.type ?? 'ANOMALY'}): ${output.anomaly?.reason ?? ''}`
        : `${parsed.workflow} failed (${output.error?.code ?? 'ERROR'}): ${output.error?.message ?? ''}`;

    this.activityLog.record({
      level,
      category: ACTIVITY_CATEGORIES.WORKFLOW,
      device_id: parsed.client_id,
      action: parsed.workflow,
      status,
      duration_ms: durationMs,
      summary,
      details: {
        action_taken: output.action_taken,
        post_url: output.post_url,
        post_excerpt: output.post_excerpt,
        debug_screenshot: output.debug_screenshot ? path.basename(output.debug_screenshot) : null,
        anomaly: output.anomaly,
        error: output.error,
        posts_count: output.posts?.length,
      },
    });
  }

  private async executeWorkflow(
    ctx: WorkflowRuntimeContext,
    parsed: WorkflowInput,
  ): Promise<WorkflowOutput> {
    const executedAt = (): string => new Date(this.now()).toISOString();

    switch (parsed.workflow) {
      case WORKFLOW_NAMES.FB_WARMUP_FEED: {
        const res = await warmupFeed(ctx, {
          warmupSeconds: parsed.input.warmup_seconds,
        });
        return {
          ok: true,
          client_id: parsed.client_id,
          workflow: parsed.workflow,
          post_url: res.url,
          post_excerpt: null,
          action_taken: 'warmed_up',
          executed_at: executedAt(),
          debug_screenshot: null,
        };
      }

      case WORKFLOW_NAMES.FB_SEARCH_POSTS: {
        const posts = await searchPosts(ctx, {
          keyword: parsed.input.keyword,
          maxScrolls: parsed.input.max_scrolls,
        });
        const first = posts[0];
        return {
          ok: true,
          client_id: parsed.client_id,
          workflow: parsed.workflow,
          post_url: first?.permalink ?? null,
          post_excerpt: first?.excerpt ?? null,
          action_taken: 'searched',
          executed_at: executedAt(),
          debug_screenshot: null,
          posts,
        };
      }

      case WORKFLOW_NAMES.FB_COMMENT_ON_POST: {
        if (parsed.input.warmup_seconds > 0) {
          await warmupFeed(ctx, { warmupSeconds: parsed.input.warmup_seconds });
        }
        const res = await commentOnPost(ctx, {
          postUrl: parsed.input.post_url,
          commentText: parsed.input.comment_text,
        });
        return {
          ok: true,
          client_id: parsed.client_id,
          workflow: parsed.workflow,
          post_url: res.post_url,
          post_excerpt: res.post_excerpt,
          action_taken: 'commented',
          executed_at: executedAt(),
          debug_screenshot: null,
        };
      }

      case WORKFLOW_NAMES.FB_CREATE_POST: {
        if (parsed.input.warmup_seconds > 0) {
          await warmupFeed(ctx, { warmupSeconds: parsed.input.warmup_seconds });
        }
        const res = await createPost(ctx, {
          content: parsed.input.content,
          targetUrl: parsed.input.target_url,
        });
        return {
          ok: true,
          client_id: parsed.client_id,
          workflow: parsed.workflow,
          post_url: res.post_url,
          post_excerpt: res.post_excerpt,
          action_taken: 'posted',
          executed_at: executedAt(),
          debug_screenshot: null,
        };
      }

      case WORKFLOW_NAMES.FB_SEARCH_AND_COMMENT: {
        const res = await fbSearchAndComment(ctx, {
          keyword: parsed.input.keyword,
          maxScrolls: parsed.input.max_scrolls,
          commentText: parsed.input.comment_text,
          warmupSeconds: parsed.input.warmup_seconds,
        });
        return {
          ok: true,
          client_id: parsed.client_id,
          workflow: parsed.workflow,
          post_url: res.post_url,
          post_excerpt: res.post_excerpt,
          action_taken: 'commented',
          executed_at: executedAt(),
          debug_screenshot: null,
          posts: res.posts,
        };
      }
    }
  }

  private async handleExecutionError(
    parsed: WorkflowInput,
    err: unknown,
    clientManager: BrowserCommandExecutor,
  ): Promise<WorkflowOutput> {
    const executedAt = new Date(this.now()).toISOString();

    if (err instanceof AccountAnomalyError) {
      const screenshotPath = await captureDebugScreenshot(
        clientManager,
        parsed.client_id,
        this.screenshotsDir,
        `ANOMALY_${err.anomalyType}`,
        this.now,
      );

      if (this.deviceManager) {
        this.deviceManager.flagDevice(parsed.client_id, {
          type: err.anomalyType,
          reason: err.reason,
          url: err.url,
          debug_screenshot: screenshotPath,
          flagged_at: executedAt,
        });
      } else {
        this.fallbackFlaggedClients.set(parsed.client_id, {
          client_id: parsed.client_id,
          type: err.anomalyType,
          reason: err.reason,
          url: err.url,
          flagged_at: executedAt,
          debug_screenshot: screenshotPath,
        });
      }

      return WorkflowOutputSchema.parse({
        ok: false,
        client_id: parsed.client_id,
        workflow: parsed.workflow,
        post_url: err.url || null,
        post_excerpt: null,
        action_taken: 'halted_anomaly',
        executed_at: executedAt,
        debug_screenshot: screenshotPath,
        error: {
          code: err.anomalyType,
          message: err.reason,
        },
        anomaly: {
          type: err.anomalyType,
          reason: err.reason,
          flagged_for_review: true,
        },
      });
    }

    if (isPlatformError(err)) {
      let screenshotPath: string | null = null;
      if (
        err.code === ERROR_CODES.TIMEOUT ||
        err.code === ERROR_CODES.ELEMENT_NOT_FOUND
      ) {
        screenshotPath = await captureDebugScreenshot(
          clientManager,
          parsed.client_id,
          this.screenshotsDir,
          err.code,
          this.now,
        );
      }

      return WorkflowOutputSchema.parse({
        ok: false,
        client_id: parsed.client_id,
        workflow: parsed.workflow,
        post_url: null,
        post_excerpt: null,
        action_taken: 'failed',
        executed_at: executedAt,
        debug_screenshot: screenshotPath,
        error: err.toRpcError(),
      });
    }

    return WorkflowOutputSchema.parse({
      ok: false,
      client_id: parsed.client_id,
      workflow: parsed.workflow,
      post_url: null,
      post_excerpt: null,
      action_taken: 'failed',
      executed_at: executedAt,
      debug_screenshot: null,
      error: {
        code: 'WORKFLOW_ERROR',
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}
