import { z } from 'zod';
import { RpcErrorSchema } from './errors.ts';

export const RPC_ACTIONS = {
  NAVIGATE: 'navigate',
  SNAPSHOT: 'snapshot',
  SCREENSHOT: 'screenshot',
  CLICK: 'click',
  TYPE: 'type',
  SCROLL: 'scroll',
  PRESS_KEY: 'press_key',
} as const;

export type RpcAction = (typeof RPC_ACTIONS)[keyof typeof RPC_ACTIONS];

export const RpcActionSchema = z.enum([
  RPC_ACTIONS.NAVIGATE,
  RPC_ACTIONS.SNAPSHOT,
  RPC_ACTIONS.SCREENSHOT,
  RPC_ACTIONS.CLICK,
  RPC_ACTIONS.TYPE,
  RPC_ACTIONS.SCROLL,
  RPC_ACTIONS.PRESS_KEY,
]);

export const NavigateParamsSchema = z.object({
  url: z.string().url(),
  waitUntil: z.enum(['load', 'domcontentloaded']).default('domcontentloaded'),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
});
export type NavigateParams = z.infer<typeof NavigateParamsSchema>;
export type NavigateParamsInput = z.input<typeof NavigateParamsSchema>;

export const SnapshotParamsSchema = z.object({
  includeInteractive: z.boolean().default(true),
  includeInteractionEvidence: z.boolean().optional(),
  interactionPostId: z.string().max(250).optional(),
  maxPosts: z.number().int().positive().max(100).default(20),
  maxTextLength: z.number().int().positive().max(5000).default(1500),
});
export type SnapshotParams = z.infer<typeof SnapshotParamsSchema>;
export type SnapshotParamsInput = z.input<typeof SnapshotParamsSchema>;

export const ScreenshotParamsSchema = z.object({
  format: z.enum(['png', 'jpeg', 'webp']).default('png'),
  quality: z.number().int().min(1).max(100).optional(),
  fullPage: z.boolean().default(false),
});
export type ScreenshotParams = z.infer<typeof ScreenshotParamsSchema>;
export type ScreenshotParamsInput = z.input<typeof ScreenshotParamsSchema>;

export const ClickParamsSchema = z
  .object({
    selector: z.string().min(1).optional(),
    ai_id: z.string().min(1).optional(),
    button: z.enum(['left', 'right', 'middle']).default('left'),
    clickCount: z.number().int().min(1).max(3).default(1),
  })
  .refine((value) => Boolean(value.selector || value.ai_id), {
    message: 'Either selector or ai_id must be provided',
  });
export type ClickParams = z.infer<typeof ClickParamsSchema>;
export type ClickParamsInput = z.input<typeof ClickParamsSchema>;

export const TypeParamsSchema = z
  .object({
    selector: z.string().min(1).optional(),
    ai_id: z.string().min(1).optional(),
    text: z.string(),
    humanize: z.boolean().default(true),
    clearFirst: z.boolean().default(false),
  })
  .refine((value) => Boolean(value.selector || value.ai_id), {
    message: 'Either selector or ai_id must be provided',
  });
export type TypeParams = z.infer<typeof TypeParamsSchema>;
export type TypeParamsInput = z.input<typeof TypeParamsSchema>;

export const ScrollParamsSchema = z.object({
  steps: z.number().int().min(1).max(30).default(3),
  deltaY: z.number().default(500),
  deltaX: z.number().default(0),
  minDelayMs: z.number().int().min(0).max(5000).default(200),
  maxDelayMs: z.number().int().min(0).max(10000).default(700),
});
export type ScrollParams = z.infer<typeof ScrollParamsSchema>;
export type ScrollParamsInput = z.input<typeof ScrollParamsSchema>;

export const KeyModifierSchema = z.enum(['Alt', 'Control', 'Meta', 'Shift']);
export type KeyModifier = z.infer<typeof KeyModifierSchema>;

export const PressKeyParamsSchema = z.object({
  key: z.string().min(1),
  keyCode: z.number().int().optional(),
  code: z.string().optional(),
  modifiers: z.array(KeyModifierSchema).optional(),
});
export type PressKeyParams = z.infer<typeof PressKeyParamsSchema>;
export type PressKeyParamsInput = z.input<typeof PressKeyParamsSchema>;

export const ACTION_PARAM_SCHEMAS = {
  [RPC_ACTIONS.NAVIGATE]: NavigateParamsSchema,
  [RPC_ACTIONS.SNAPSHOT]: SnapshotParamsSchema,
  [RPC_ACTIONS.SCREENSHOT]: ScreenshotParamsSchema,
  [RPC_ACTIONS.CLICK]: ClickParamsSchema,
  [RPC_ACTIONS.TYPE]: TypeParamsSchema,
  [RPC_ACTIONS.SCROLL]: ScrollParamsSchema,
  [RPC_ACTIONS.PRESS_KEY]: PressKeyParamsSchema,
} as const;

export type ActionParamsMap = {
  navigate: NavigateParams;
  snapshot: SnapshotParams;
  screenshot: ScreenshotParams;
  click: ClickParams;
  type: TypeParams;
  scroll: ScrollParams;
  press_key: PressKeyParams;
};

export const RpcRequestSchema = z.object({
  id: z.string().min(1),
  action: RpcActionSchema,
  params: z.record(z.string(), z.unknown()).default({}),
});
export type RpcRequest = z.infer<typeof RpcRequestSchema>;

export const RpcResponseSchema = z.object({
  id: z.string().min(1),
  ok: z.boolean(),
  data: z.unknown().optional(),
  error: RpcErrorSchema.optional(),
});
export type RpcResponse = z.infer<typeof RpcResponseSchema>;

export const ClientMetadataSchema = z.object({
  profileName: z.string().optional(),
  userAgent: z.string().optional(),
  extensionVersion: z.string().optional(),
  attachedTabId: z.number().int().nullable().optional(),
  url: z.string().optional(),
  title: z.string().optional(),
  debuggerAttached: z.boolean().optional(),
});
export type ClientMetadata = z.infer<typeof ClientMetadataSchema>;

export const WsPingSchema = z.object({
  type: z.literal('ping'),
  ts: z.number(),
});
export type WsPing = z.infer<typeof WsPingSchema>;

export const WsPongSchema = z.object({
  type: z.literal('pong'),
  ts: z.number(),
});
export type WsPong = z.infer<typeof WsPongSchema>;

export const WsHelloSchema = z.object({
  type: z.literal('hello'),
  clientId: z.string().min(1),
  metadata: ClientMetadataSchema.optional(),
});
export type WsHello = z.infer<typeof WsHelloSchema>;

export const WsStatusSchema = z.object({
  type: z.literal('status'),
  attachedTabId: z.number().int().nullable(),
  url: z.string().optional(),
  title: z.string().optional(),
  debuggerAttached: z.boolean(),
});
export type WsStatus = z.infer<typeof WsStatusSchema>;

export const WsControlMessageSchema = z.discriminatedUnion('type', [
  WsPingSchema,
  WsPongSchema,
  WsHelloSchema,
  WsStatusSchema,
]);
export type WsControlMessage = z.infer<typeof WsControlMessageSchema>;

export const ElementRectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type ElementRect = z.infer<typeof ElementRectSchema>;

export const InteractiveElementSchema = z.object({
  ai_id: z.string(),
  tag: z.string(),
  role: z.string().nullable().optional(),
  ariaLabel: z.string().nullable().optional(),
  placeholder: z.string().nullable().optional(),
  text: z.string().optional(),
  href: z.string().nullable().optional(),
  contentEditable: z.boolean().optional(),
  dialog_id: z.string().optional(),
  focused: z.boolean().optional(),
  editor_text: z.string().optional(),
  rect: ElementRectSchema,
});
export type InteractiveElement = z.infer<typeof InteractiveElementSchema>;

export const SnapshotPostSchema = z.object({
  ai_id: z.string(),
  author: z.string().nullable().optional(),
  permalink: z.string().nullable().optional(),
  text: z.string(),
  message: z.string().optional(),
  dialog_id: z.string().optional(),
  comments: z.array(z.object({ id: z.string(), texts: z.array(z.string()) })).optional(),
  interactiveElements: z.array(InteractiveElementSchema).default([]),
});
export type SnapshotPost = z.infer<typeof SnapshotPostSchema>;

export const ViewportSchema = z.object({
  width: z.number(),
  height: z.number(),
  scrollX: z.number(),
  scrollY: z.number(),
});
export type Viewport = z.infer<typeof ViewportSchema>;

export const SnapshotResultSchema = z.object({
  url: z.string(),
  title: z.string(),
  viewport: ViewportSchema,
  bodyTextExcerpt: z.string(),
  interactionEvidence: z.literal(true).optional(),
  moderationPending: z.boolean().optional(),
  posts: z.array(SnapshotPostSchema),
  elements: z.array(InteractiveElementSchema),
});
export type SnapshotResult = z.infer<typeof SnapshotResultSchema>;

export const ClientStatusSchema = z.enum(['idle', 'busy']);
export type ClientStatus = z.infer<typeof ClientStatusSchema>;

export const ClientInfoSchema = z.object({
  clientId: z.string(),
  profileName: z.string().optional(),
  status: ClientStatusSchema,
  connectedAt: z.string(),
  lastHeartbeatAt: z.string(),
  debuggerAttached: z.boolean(),
  attachedTabId: z.number().int().nullable(),
  currentUrl: z.string().optional(),
  currentTitle: z.string().optional(),
  activeRequestId: z.string().nullable().optional(),
});
export type ClientInfo = z.infer<typeof ClientInfoSchema>;
