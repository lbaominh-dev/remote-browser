import { z } from 'zod';
import { ACTION_PARAM_SCHEMAS, RPC_ACTIONS } from './rpc.ts';

const params = ACTION_PARAM_SCHEMAS;
const selector = z.string().trim().min(1).max(1_000).describe('A stable CSS selector');

export const WorkflowStepSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal(RPC_ACTIONS.NAVIGATE),
    params: params.navigate.strict().extend({
      url: z.url({ protocol: /^https?$/ }).max(2_048),
    }),
  }),
  z.strictObject({
    action: z.literal(RPC_ACTIONS.CLICK),
    params: z.strictObject({
      selector,
      button: params.click.shape.button,
      clickCount: params.click.shape.clickCount,
    }),
  }),
  z.strictObject({
    action: z.literal(RPC_ACTIONS.TYPE),
    params: z.strictObject({
      selector,
      text: params.type.shape.text.max(4_000),
      humanize: params.type.shape.humanize,
      clearFirst: params.type.shape.clearFirst,
    }),
  }),
  z.strictObject({
    action: z.literal(RPC_ACTIONS.SCROLL),
    params: params.scroll.strict(),
  }),
  z.strictObject({
    action: z.literal(RPC_ACTIONS.PRESS_KEY),
    params: params.press_key.strict().extend({
      key: params.press_key.shape.key.trim().max(40),
      code: z.string().max(40).optional(),
      modifiers: params.press_key.shape.modifiers.unwrap().max(4).optional(),
    }),
  }),
  z.strictObject({
    action: z.literal(RPC_ACTIONS.SNAPSHOT),
    params: params.snapshot.strict(),
  }),
  z.strictObject({
    action: z.literal(RPC_ACTIONS.SCREENSHOT),
    params: params.screenshot.strict(),
  }),
]);

export const CreateWorkflowSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).default(''),
  steps: z.array(WorkflowStepSchema).min(1).max(50).describe('Browser actions in order'),
});

export type WorkflowDefinition = z.infer<typeof CreateWorkflowSchema> & {
  id: string;
  created_at: number;
};
