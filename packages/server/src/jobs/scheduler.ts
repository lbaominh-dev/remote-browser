import { createHash } from 'node:crypto';
import { DEVICE_RUNTIME_STATES, JOB_STAGES, WORKFLOW_NAMES } from '../../../shared/src/index.ts';
import type { DeviceView, JobRecord } from '../../../shared/src/index.ts';
import type { DeviceManager } from '../ws/device-manager.ts';
import type { WorkflowEngine } from '../workflows/index.ts';
import { facebookDestination, facebookPost, normalizeContent } from '../workflows/facebook-target.ts';
import type { JobInteraction, JobResult, JobStore } from './job-store.ts';

export interface JobSchedulerOptions {
  jobStore: JobStore;
  deviceManager: DeviceManager;
  workflowEngine: Pick<WorkflowEngine, 'run'>;
  startupGraceMs?: number;
  pollIntervalMs?: number;
  onError?: (error: unknown) => void;
}

function jobInteraction(job: JobRecord): JobInteraction | null | undefined {
  const comment = job.workflow === WORKFLOW_NAMES.FB_COMMENT_ON_POST;
  if (!comment && job.workflow !== WORKFLOW_NAMES.FB_CREATE_POST) return undefined;
  const target = comment ? job.payload.post_url : job.payload.target_url;
  const content = comment ? job.payload.comment_text : job.payload.content;
  if (typeof target !== 'string' || typeof content !== 'string' || !normalizeContent(content)) return null;
  const contentHash = createHash('sha256').update(normalizeContent(content)).digest('hex');
  if (comment) {
    const post = facebookPost(target);
    return post ? { key: `comment:${post.id}`, targetUrl: post.url, contentHash } : null;
  }
  const destination = facebookDestination(target);
  return destination ? { key: `post:${destination}:${contentHash}`, targetUrl: destination, contentHash } : null;
}

export class JobScheduler {
  private readonly jobStore: JobStore;
  private readonly deviceManager: DeviceManager;
  private readonly workflowEngine: Pick<WorkflowEngine, 'run'>;
  private readonly startupGraceMs: number;
  private readonly pollIntervalMs: number;
  private readonly onError: (error: unknown) => void;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private inGraceWindow = false;
  private active = false;
  private readonly inProgressDeviceIds = new Set<string>();

  constructor(options: JobSchedulerOptions) {
    this.jobStore = options.jobStore;
    this.deviceManager = options.deviceManager;
    this.workflowEngine = options.workflowEngine;
    this.startupGraceMs = options.startupGraceMs ?? 30_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;
    this.onError = options.onError ?? (() => {});
  }

  start(): void {
    if (this.active || this.inGraceWindow) return;

    if (this.startupGraceMs <= 0) {
      this.activatePolling();
      return;
    }

    this.inGraceWindow = true;
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null;
      this.inGraceWindow = false;
      this.activatePolling();
    }, this.startupGraceMs);
    this.graceTimer.unref();
  }

  stop(): void {
    if (this.graceTimer !== null) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.inGraceWindow = false;
    this.active = false;
  }

  isInGraceWindow(): boolean {
    return this.inGraceWindow;
  }

  isActive(): boolean {
    return this.active;
  }

  async tick(now = Date.now()): Promise<number> {
    if (!this.active) return 0;

    const dueJobs = this.jobStore.getDuePendingJobs(now);
    let dispatched = 0;

    for (const job of dueJobs) {
      const interaction = jobInteraction(job);
      if (interaction === null) {
        this.jobStore.failPending(job.id, 'INVALID_JOB_TARGET', now);
        continue;
      }
      const state = interaction && this.jobStore.getInteractionState(interaction.key);
      if (state === 'reserved' || state === 'submitting') continue;
      if (state) {
        this.jobStore.failPending(job.id, 'DUPLICATE_INTERACTION', now);
        continue;
      }
      const { device } = this.resolveTarget(job, now, Boolean(interaction));
      if (!device || !this.jobStore.markRunning(job.id, device.id, null, now, interaction)) continue;
      this.inProgressDeviceIds.add(device.id);
      dispatched += 1;

      void this.executeJob(job, device.id, Boolean(interaction))
        .catch(this.onError)
        .finally(() => this.inProgressDeviceIds.delete(device.id));
    }

    return dispatched;
  }

  private activatePolling(): void {
    this.active = true;
    void this.tick().catch(this.onError);
    this.pollTimer = setInterval(() => {
      void this.tick().catch(this.onError);
    }, this.pollIntervalMs);
    this.pollTimer.unref();
  }

  describeJob(job: JobRecord, now = Date.now()) {
    let wait_reason: string | null = null;
    if (job.status === 'pending') {
      const interaction = jobInteraction(job);
      if (job.scheduled_at !== null && job.scheduled_at > now) {
        wait_reason = 'SCHEDULED';
      } else if (this.inGraceWindow) {
        wait_reason = 'HUB_STARTING';
      } else if (interaction && this.jobStore.getInteractionState(interaction.key)) {
        wait_reason = 'MATCHING_INTERACTION';
      } else {
        wait_reason = this.resolveTarget(job, now, Boolean(interaction)).reason;
      }
    }
    return { ...job, wait_reason, needs_review: job.status === 'failed' && job.stage === JOB_STAGES.SUBMITTING };
  }

  private resolveTarget(job: JobRecord, now: number, enforceLimits: boolean): { device?: DeviceView; reason: string } {
    const targetTag =
      typeof job.payload.target_tag === 'string' && job.payload.target_tag.trim().length > 0
        ? job.payload.target_tag.trim()
        : undefined;
    const pinned = job.requested_device_id ? this.deviceManager.getDevice(job.requested_device_id) : null;
    const candidates = job.requested_device_id
      ? pinned ? [pinned] : []
      : this.deviceManager.listDevices({ tag: targetTag });
    let limited = false;
    for (const device of candidates) {
      if (device.state !== DEVICE_RUNTIME_STATES.ONLINE_IDLE || this.inProgressDeviceIds.has(device.id)) continue;
      if (enforceLimits && !this.withinLimits(device, now)) {
        limited = true;
        continue;
      }
      return { device, reason: 'AWAITING_DISPATCH' };
    }
    return { reason: limited ? 'RATE_LIMIT' : 'NO_IDLE_DEVICE' };
  }

  private withinLimits(device: DeviceView, now: number): boolean {
    const usage = this.jobStore.getUsage(device.id, now);
    return usage.hourly < device.max_actions_per_hour && usage.daily < device.max_actions_per_day;
  }

  private async executeJob(job: JobRecord, deviceId: string, managedInteraction: boolean): Promise<void> {
    let result: JobResult;
    let submitting = false;
    try {
      const output = await this.workflowEngine.run(
        {
          workflow: job.workflow,
          client_id: deviceId,
          input: job.payload,
        },
        {
          onStageChange: (stage) => {
            if (managedInteraction && stage === JOB_STAGES.SUBMITTING) {
              const current = this.deviceManager.getDevice(deviceId);
              if (!current?.online || current.status !== 'active') throw new Error('DEVICE_UNAVAILABLE_BEFORE_SUBMIT');
              if (!this.withinLimits(current, Date.now())) throw new Error('RATE_LIMIT_BEFORE_SUBMIT');
            }
            this.jobStore.updateStage(job.id, stage);
            if (stage === JOB_STAGES.SUBMITTING) submitting = true;
          },
        },
      );

      result = output.ok
        ? managedInteraction && (!submitting || !facebookPost(output.post_url))
          ? { error: 'MISSING_CONFIRMATION', message: 'The workflow did not provide a confirmed Facebook post URL' }
          : { url: output.post_url }
        : { error: output.error?.code ?? output.action_taken ?? 'WORKFLOW_FAILED', message: output.error?.message };
    } catch (err) {
      result = { error: err instanceof Error ? err.message : String(err) };
    }
    this.jobStore.finish(job.id, result);
  }
}
