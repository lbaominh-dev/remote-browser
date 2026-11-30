import { z } from 'zod';

export const DEVICE_DB_STATUSES = {
  ACTIVE: 'active',
  PAUSED: 'paused',
  FLAGGED: 'flagged',
  REVOKED: 'revoked',
} as const;

export type DeviceDbStatus = (typeof DEVICE_DB_STATUSES)[keyof typeof DEVICE_DB_STATUSES];

export const DeviceDbStatusSchema = z.enum([
  DEVICE_DB_STATUSES.ACTIVE,
  DEVICE_DB_STATUSES.PAUSED,
  DEVICE_DB_STATUSES.FLAGGED,
  DEVICE_DB_STATUSES.REVOKED,
]);

export const DEVICE_RUNTIME_STATES = {
  ONLINE_IDLE: 'online_idle',
  ONLINE_BUSY: 'online_busy',
  OFFLINE: 'offline',
  FLAGGED: 'flagged',
  PAUSED: 'paused',
  REVOKED: 'revoked',
} as const;

export type DeviceRuntimeState =
  (typeof DEVICE_RUNTIME_STATES)[keyof typeof DEVICE_RUNTIME_STATES];

export const DeviceRuntimeStateSchema = z.enum([
  DEVICE_RUNTIME_STATES.ONLINE_IDLE,
  DEVICE_RUNTIME_STATES.ONLINE_BUSY,
  DEVICE_RUNTIME_STATES.OFFLINE,
  DEVICE_RUNTIME_STATES.FLAGGED,
  DEVICE_RUNTIME_STATES.PAUSED,
  DEVICE_RUNTIME_STATES.REVOKED,
]);

export const JOB_STATUSES = {
  PENDING: 'pending',
  RUNNING: 'running',
  DONE: 'done',
  FAILED: 'failed',
} as const;

export type JobStatus = (typeof JOB_STATUSES)[keyof typeof JOB_STATUSES];

export const JobStatusSchema = z.enum([
  JOB_STATUSES.PENDING,
  JOB_STATUSES.RUNNING,
  JOB_STATUSES.DONE,
  JOB_STATUSES.FAILED,
]);

export const JOB_STAGES = {
  WARMUP: 'warmup',
  SEARCHING: 'searching',
  SUBMITTING: 'submitting',
} as const;

export type JobStage = (typeof JOB_STAGES)[keyof typeof JOB_STAGES];

export const JobStageSchema = z.enum([
  JOB_STAGES.WARMUP,
  JOB_STAGES.SEARCHING,
  JOB_STAGES.SUBMITTING,
]);

export const DeviceMetaSchema = z
  .object({
    chromeVersion: z.string().optional(),
    os: z.string().optional(),
    userAgent: z.string().optional(),
    extensionVersion: z.string().optional(),
    profileName: z.string().optional(),
    lastIp: z.string().optional(),
    flagReason: z.string().optional(),
    flagType: z.string().optional(),
    flagScreenshot: z.string().nullable().optional(),
    flaggedAt: z.string().optional(),
    flagUrl: z.string().optional(),
  })
  .catchall(z.unknown());

export type DeviceMeta = z.infer<typeof DeviceMetaSchema>;

export const DeviceRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  tags: z.array(z.string()),
  status: DeviceDbStatusSchema,
  max_actions_per_hour: z.number().int().positive(),
  max_actions_per_day: z.number().int().positive(),
  meta: DeviceMetaSchema,
  last_seen_at: z.number().int().nullable(),
  created_at: z.number().int(),
});

export type DeviceRecord = z.infer<typeof DeviceRecordSchema>;

export const DeviceViewSchema = DeviceRecordSchema.extend({
  state: DeviceRuntimeStateSchema,
  online: z.boolean(),
  busy: z.boolean(),
  debugger_attached: z.boolean(),
  attached_tab_id: z.number().int().nullable(),
  attached_tab_url: z.string().nullable(),
  attached_tab_title: z.string().nullable(),
  connected_at: z.string().nullable(),
  last_heartbeat_at: z.string().nullable(),
  active_request_id: z.string().nullable(),
});

export type DeviceView = z.infer<typeof DeviceViewSchema>;

export const CreateDeviceInputSchema = z.object({
  id: z.string().min(1).max(128).optional(),
  name: z.string().min(1).max(200),
  tags: z.array(z.string().min(1)).default([]),
  max_actions_per_hour: z.number().int().min(1).max(1000).default(5),
  max_actions_per_day: z.number().int().min(1).max(1000).default(20),
  meta: DeviceMetaSchema.default({}),
});

export type CreateDeviceInput = z.infer<typeof CreateDeviceInputSchema>;
export type CreateDeviceInputRaw = z.input<typeof CreateDeviceInputSchema>;

export const UpdateDeviceInputSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  tags: z.array(z.string().min(1)).optional(),
  max_actions_per_hour: z.number().int().min(1).max(1000).optional(),
  max_actions_per_day: z.number().int().min(1).max(1000).optional(),
  status: z.enum([DEVICE_DB_STATUSES.ACTIVE, DEVICE_DB_STATUSES.PAUSED]).optional(),
  clear_flag: z.boolean().optional(),
});

export type UpdateDeviceInput = z.infer<typeof UpdateDeviceInputSchema>;

export const ListDevicesQuerySchema = z.object({
  state: DeviceRuntimeStateSchema.optional(),
  tag: z.string().min(1).optional(),
  only_online: z.preprocess((value) => {
    if (value === true || value === 'true' || value === '1') return true;
    if (value === false || value === 'false' || value === '0') return false;
    return undefined;
  }, z.boolean().optional()),
});

export type ListDevicesQuery = z.infer<typeof ListDevicesQuerySchema>;

export const WsAuthSchema = z.object({
  type: z.literal('auth'),
  token: z.string().min(1),
  meta: DeviceMetaSchema.optional(),
});

export type WsAuth = z.infer<typeof WsAuthSchema>;

export const WsAuthOkSchema = z.object({
  type: z.literal('auth_ok'),
  deviceId: z.string().min(1),
  name: z.string().min(1),
  status: DeviceDbStatusSchema,
});

export type WsAuthOk = z.infer<typeof WsAuthOkSchema>;

export const JobRecordSchema = z.object({
  id: z.string().min(1),
  device_id: z.string().nullable(),
  requested_device_id: z.string().nullable(),
  workflow: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
  status: JobStatusSchema,
  stage: JobStageSchema.nullable(),
  error_reason: z.string().nullable(),
  error_message: z.string().nullable(),
  result_url: z.string().nullable(),
  scheduled_at: z.number().int().nullable(),
  updated_at: z.number().int(),
  created_at: z.number().int(),
});

export type JobRecord = z.infer<typeof JobRecordSchema>;
