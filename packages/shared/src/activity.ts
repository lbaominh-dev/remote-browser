import { z } from 'zod';

export const ACTIVITY_LEVELS = {
  INFO: 'info',
  WARN: 'warn',
  ERROR: 'error',
} as const;

export type ActivityLevel = (typeof ACTIVITY_LEVELS)[keyof typeof ACTIVITY_LEVELS];

export const ActivityLevelSchema = z.enum([
  ACTIVITY_LEVELS.INFO,
  ACTIVITY_LEVELS.WARN,
  ACTIVITY_LEVELS.ERROR,
]);

export const ACTIVITY_CATEGORIES = {
  DEVICE: 'device',
  COMMAND: 'command',
  WORKFLOW: 'workflow',
  AUTH: 'auth',
  SYSTEM: 'system',
} as const;

export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[keyof typeof ACTIVITY_CATEGORIES];

export const ActivityCategorySchema = z.enum([
  ACTIVITY_CATEGORIES.DEVICE,
  ACTIVITY_CATEGORIES.COMMAND,
  ACTIVITY_CATEGORIES.WORKFLOW,
  ACTIVITY_CATEGORIES.AUTH,
  ACTIVITY_CATEGORIES.SYSTEM,
]);

export const ACTIVITY_STATUSES = {
  OK: 'ok',
  ERROR: 'error',
  HALTED: 'halted',
} as const;

export type ActivityStatus = (typeof ACTIVITY_STATUSES)[keyof typeof ACTIVITY_STATUSES];

export const ActivityStatusSchema = z.enum([
  ACTIVITY_STATUSES.OK,
  ACTIVITY_STATUSES.ERROR,
  ACTIVITY_STATUSES.HALTED,
]);

export const ActivityLogRecordSchema = z.object({
  id: z.number().int().positive(),
  ts: z.number().int(),
  level: ActivityLevelSchema,
  category: ActivityCategorySchema,
  device_id: z.string().nullable(),
  action: z.string().min(1),
  status: ActivityStatusSchema,
  duration_ms: z.number().int().nonnegative().nullable(),
  summary: z.string(),
  details: z.record(z.string(), z.unknown()),
});

export type ActivityLogRecord = z.infer<typeof ActivityLogRecordSchema>;

export const ListActivityLogsQuerySchema = z.object({
  device_id: z.string().min(1).optional(),
  category: ActivityCategorySchema.optional(),
  level: ActivityLevelSchema.optional(),
  status: ActivityStatusSchema.optional(),
  search: z.string().min(1).optional(),
  limit: z.preprocess(
    (value) => (value === undefined || value === '' ? 100 : Number(value)),
    z.number().int().min(1).max(500).default(100),
  ),
  before_id: z.preprocess(
    (value) => (value === undefined || value === '' ? undefined : Number(value)),
    z.number().int().positive().optional(),
  ),
});

export type ListActivityLogsQuery = z.infer<typeof ListActivityLogsQuerySchema>;
export type ListActivityLogsQueryInput = z.input<typeof ListActivityLogsQuerySchema>;
