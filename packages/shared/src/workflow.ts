import { z } from 'zod';

export const WORKFLOW_NAMES = {
  FB_SEARCH_AND_COMMENT: 'fb_search_and_comment',
  FB_WARMUP_FEED: 'fb_warmup_feed',
  FB_SEARCH_POSTS: 'fb_search_posts',
  FB_COMMENT_ON_POST: 'fb_comment_on_post',
  FB_CREATE_POST: 'fb_create_post',
} as const;

export type WorkflowName = (typeof WORKFLOW_NAMES)[keyof typeof WORKFLOW_NAMES];

export const WorkflowNameSchema = z.enum([
  WORKFLOW_NAMES.FB_SEARCH_AND_COMMENT,
  WORKFLOW_NAMES.FB_WARMUP_FEED,
  WORKFLOW_NAMES.FB_SEARCH_POSTS,
  WORKFLOW_NAMES.FB_COMMENT_ON_POST,
  WORKFLOW_NAMES.FB_CREATE_POST,
]);

export const ANOMALY_TYPES = {
  CHECKPOINT: 'CHECKPOINT',
  LOGIN_WALL: 'LOGIN_WALL',
  FEATURE_BLOCK: 'FEATURE_BLOCK',
} as const;

export type AnomalyType = (typeof ANOMALY_TYPES)[keyof typeof ANOMALY_TYPES];

export const AnomalyTypeSchema = z.enum([
  ANOMALY_TYPES.CHECKPOINT,
  ANOMALY_TYPES.LOGIN_WALL,
  ANOMALY_TYPES.FEATURE_BLOCK,
]);

export const FbSearchAndCommentWorkflowSchema = z.object({
  workflow: z.literal(WORKFLOW_NAMES.FB_SEARCH_AND_COMMENT),
  client_id: z.string().min(1),
  input: z.object({
    keyword: z.string().min(1),
    max_scrolls: z.number().int().min(1).max(30).default(5),
    comment_text: z.string().min(1),
    warmup_seconds: z.number().min(0).max(300).default(20),
  }),
});

export const FbWarmupFeedWorkflowSchema = z.object({
  workflow: z.literal(WORKFLOW_NAMES.FB_WARMUP_FEED),
  client_id: z.string().min(1),
  input: z
    .object({
      warmup_seconds: z.number().min(0).max(300).default(20),
    })
    .default({ warmup_seconds: 20 }),
});

export const FbSearchPostsWorkflowSchema = z.object({
  workflow: z.literal(WORKFLOW_NAMES.FB_SEARCH_POSTS),
  client_id: z.string().min(1),
  input: z.object({
    keyword: z.string().min(1),
    max_scrolls: z.number().int().min(1).max(30).default(5),
  }),
});

export const FbCommentOnPostWorkflowSchema = z.object({
  workflow: z.literal(WORKFLOW_NAMES.FB_COMMENT_ON_POST),
  client_id: z.string().min(1),
  input: z.object({
    post_url: z.string().url(),
    comment_text: z.string().min(1),
    warmup_seconds: z.number().min(0).max(300).default(0),
  }),
});

export const FbCreatePostWorkflowSchema = z.object({
  workflow: z.literal(WORKFLOW_NAMES.FB_CREATE_POST),
  client_id: z.string().min(1),
  input: z.object({
    content: z.string().min(1),
    target_url: z.string().url().default('https://www.facebook.com/'),
    warmup_seconds: z.number().min(0).max(300).default(0),
  }),
});

export const WorkflowInputSchema = z.discriminatedUnion('workflow', [
  FbSearchAndCommentWorkflowSchema,
  FbWarmupFeedWorkflowSchema,
  FbSearchPostsWorkflowSchema,
  FbCommentOnPostWorkflowSchema,
  FbCreatePostWorkflowSchema,
]);

export type WorkflowInput = z.infer<typeof WorkflowInputSchema>;
export type WorkflowInputRaw = z.input<typeof WorkflowInputSchema>;

export const ExtractedPostSchema = z.object({
  ai_id: z.string(),
  author: z.string().nullable().optional(),
  permalink: z.string().nullable().optional(),
  text: z.string(),
  excerpt: z.string(),
});
export type ExtractedPost = z.infer<typeof ExtractedPostSchema>;

export const WorkflowErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  details: z.unknown().optional(),
});
export type WorkflowError = z.infer<typeof WorkflowErrorSchema>;

export const WorkflowAnomalySchema = z.object({
  type: AnomalyTypeSchema,
  reason: z.string(),
  flagged_for_review: z.literal(true),
});
export type WorkflowAnomaly = z.infer<typeof WorkflowAnomalySchema>;

export const WorkflowOutputSchema = z.object({
  ok: z.boolean(),
  client_id: z.string(),
  workflow: WorkflowNameSchema.optional(),
  post_url: z.string().nullable(),
  post_excerpt: z.string().nullable(),
  action_taken: z.string(),
  executed_at: z.string(),
  debug_screenshot: z.string().nullable(),
  error: WorkflowErrorSchema.optional(),
  anomaly: WorkflowAnomalySchema.optional(),
  posts: z.array(ExtractedPostSchema).optional(),
});
export type WorkflowOutput = z.infer<typeof WorkflowOutputSchema>;

export const ClientAnomalyFlagSchema = z.object({
  client_id: z.string(),
  type: AnomalyTypeSchema,
  reason: z.string(),
  url: z.string().optional(),
  flagged_at: z.string(),
  debug_screenshot: z.string().nullable(),
});
export type ClientAnomalyFlag = z.infer<typeof ClientAnomalyFlagSchema>;
