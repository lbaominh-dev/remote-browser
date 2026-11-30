import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, z } from 'zod';
import { CreateWorkflowSchema, WorkflowNameSchema, isPlatformError } from '../../../shared/src/index.ts';
import { extractBearerToken, timingSafeTokenEqual } from '../config.ts';
import type { DeviceManager } from '../ws/device-manager.ts';
import type { WorkflowDefinitionStore } from '../workflows/definition-store.ts';
import type { WorkflowEngine } from '../workflows/index.ts';

export interface McpRoutesOptions {
  deviceManager: DeviceManager;
  workflowEngine?: WorkflowEngine;
  workflowDefinitions: WorkflowDefinitionStore;
  adminApiKey: string;
  isShuttingDown?: () => boolean;
}

function formatToolError(err: unknown): CallToolResult {
  if (isPlatformError(err)) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({ error: err.toRpcError() }),
        },
      ],
    };
  }

  if (err instanceof ZodError) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: {
              code: 'INVALID_PARAMS',
              message: 'Invalid tool parameters',
              details: err.issues,
            },
          }),
        },
      ],
    };
  }

  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          error: {
            code: 'INTERNAL_ERROR',
            message: err instanceof Error ? err.message : String(err),
          },
        }),
      },
    ],
  };
}

function jsonToolResult(data: unknown): CallToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(data),
      },
    ],
  };
}

export function createMcpServer(
  deviceManager: DeviceManager,
  workflowEngine: WorkflowEngine | undefined,
  workflowDefinitions: WorkflowDefinitionStore,
): McpServer {
  const server = new McpServer({
    name: 'remote-browser-platform',
    version: '0.1.0',
  });

  server.registerTool(
    'list_devices',
    {
      description:
        'List registered browser devices with merged persistent + live runtime state. Supports filtering by tag and only_online.',
      inputSchema: {
        tag: z.string().min(1).optional().describe('Filter devices containing this tag'),
        only_online: z
          .boolean()
          .optional()
          .describe('If true, return only currently connected devices'),
      },
    },
    async ({ tag, only_online }) => {
      try {
        const devices = deviceManager.listDevices({ tag, only_online });
        const compact = devices.map((d) => ({
          id: d.id,
          name: d.name,
          state: d.state,
          tags: d.tags,
          max_actions_per_hour: d.max_actions_per_hour,
          attached_tab_url: d.attached_tab_url,
          last_seen_at: d.last_seen_at,
        }));
        return jsonToolResult(compact);
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    'list_clients',
    {
      description: 'List all currently connected Chrome Extension browser clients and their status.',
      inputSchema: {},
    },
    async () => {
      try {
        return jsonToolResult(deviceManager.listClients());
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    'navigate',
    {
      description: 'Navigate the attached Chrome tab on a remote client to a URL.',
      inputSchema: {
        clientId: z.string().min(1).describe('Connected browser client/device ID'),
        url: z.string().url().describe('Target URL to navigate to'),
        waitUntil: z
          .enum(['load', 'domcontentloaded'])
          .optional()
          .describe('Lifecycle event to wait for'),
        timeoutMs: z
          .number()
          .int()
          .positive()
          .max(120_000)
          .optional()
          .describe('Navigation timeout in milliseconds'),
      },
    },
    async ({ clientId, url, waitUntil, timeoutMs }) => {
      try {
        const result = await deviceManager.navigate(clientId, {
          url,
          waitUntil,
          timeoutMs,
        });
        return jsonToolResult(result);
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    'snapshot',
    {
      description:
        'Capture a distilled DOM snapshot with tagged interactive elements (ai_id) and articles.',
      inputSchema: {
        clientId: z.string().min(1).describe('Connected browser client/device ID'),
        includeInteractive: z.boolean().optional(),
        maxPosts: z.number().int().positive().max(100).optional(),
        maxTextLength: z.number().int().positive().max(5000).optional(),
      },
    },
    async ({ clientId, includeInteractive, maxPosts, maxTextLength }) => {
      try {
        const result = await deviceManager.snapshot(clientId, {
          includeInteractive,
          maxPosts,
          maxTextLength,
        });
        return jsonToolResult(result);
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    'click',
    {
      description:
        'Scroll an element into view and click it using trusted CDP mouse events (by ai_id or CSS selector).',
      inputSchema: {
        clientId: z.string().min(1).describe('Connected browser client/device ID'),
        ai_id: z.string().min(1).optional().describe('Element data-ai-id from snapshot'),
        selector: z.string().min(1).optional().describe('CSS selector fallback'),
        button: z.enum(['left', 'right', 'middle']).optional(),
        clickCount: z.number().int().min(1).max(3).optional(),
      },
    },
    async ({ clientId, ai_id, selector, button, clickCount }) => {
      try {
        const result = await deviceManager.click(clientId, {
          ai_id,
          selector,
          button,
          clickCount,
        });
        return jsonToolResult(result);
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    'type',
    {
      description:
        'Focus an element via CDP click and type text (humanized Unicode/UTF-8 supported via Input.insertText).',
      inputSchema: {
        clientId: z.string().min(1).describe('Connected browser client/device ID'),
        ai_id: z.string().min(1).optional().describe('Element data-ai-id from snapshot'),
        selector: z.string().min(1).optional().describe('CSS selector fallback'),
        text: z.string().describe('Text content to type'),
        humanize: z.boolean().optional(),
        clearFirst: z.boolean().optional(),
      },
    },
    async ({ clientId, ai_id, selector, text, humanize, clearFirst }) => {
      try {
        const result = await deviceManager.type(clientId, {
          ai_id,
          selector,
          text,
          humanize,
          clearFirst,
        });
        return jsonToolResult(result);
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    'scroll',
    {
      description: 'Scroll the page using randomized mouse wheel events across multiple steps.',
      inputSchema: {
        clientId: z.string().min(1).describe('Connected browser client/device ID'),
        steps: z.number().int().min(1).max(30).optional(),
        deltaY: z.number().optional(),
        deltaX: z.number().optional(),
        minDelayMs: z.number().int().min(0).max(5000).optional(),
        maxDelayMs: z.number().int().min(0).max(10000).optional(),
      },
    },
    async ({ clientId, steps, deltaY, deltaX, minDelayMs, maxDelayMs }) => {
      try {
        const result = await deviceManager.scroll(clientId, {
          steps,
          deltaY,
          deltaX,
          minDelayMs,
          maxDelayMs,
        });
        return jsonToolResult(result);
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    'press_key',
    {
      description: 'Dispatch a trusted keyboard key press (e.g. Enter, Escape, Tab) via CDP.',
      inputSchema: {
        clientId: z.string().min(1).describe('Connected browser client/device ID'),
        key: z.string().min(1).describe('Key name (e.g. Enter, Escape, Tab, a)'),
        keyCode: z.number().int().optional(),
        code: z.string().optional(),
        modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).optional(),
      },
    },
    async ({ clientId, key, keyCode, code, modifiers }) => {
      try {
        const result = await deviceManager.pressKey(clientId, {
          key,
          keyCode,
          code,
          modifiers,
        });
        return jsonToolResult(result);
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    'screenshot',
    {
      description: 'Capture a screenshot of the attached tab and return it as an image content block.',
      inputSchema: {
        clientId: z.string().min(1).describe('Connected browser client/device ID'),
        format: z.enum(['png', 'jpeg', 'webp']).optional(),
        quality: z.number().int().min(1).max(100).optional(),
        fullPage: z.boolean().optional(),
      },
    },
    async ({ clientId, format, quality, fullPage }) => {
      try {
        const result = await deviceManager.screenshot(clientId, {
          format,
          quality,
          fullPage,
        });
        const imgFormat = result?.format ?? format ?? 'png';
        return {
          content: [
            {
              type: 'image',
              data: result.data,
              mimeType: `image/${imgFormat}`,
            },
            {
              type: 'text',
              text: `Captured ${imgFormat} screenshot from client "${clientId}".`,
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    'create_workflow',
    {
      description: 'Save a custom workflow to the dashboard. Provide a name and ordered browser steps. This does not run the workflow or contact a browser.',
      inputSchema: CreateWorkflowSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (input) => {
      try {
        return jsonToolResult(workflowDefinitions.create(input));
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  if (workflowEngine) {
    server.registerTool(
      'run_workflow',
      {
        description:
          'Execute a standardized high-level automation workflow (fb_search_and_comment, fb_warmup_feed, fb_search_posts, fb_comment_on_post, fb_create_post) with built-in anomaly detection, retries, and debug screenshot capture.',
        inputSchema: {
          workflow: WorkflowNameSchema.describe('Workflow name to execute'),
          client_id: z.string().min(1).describe('Target connected browser client/device ID'),
          input: z
            .record(z.string(), z.unknown())
            .default({})
            .describe('Workflow-specific input payload'),
        },
      },
      async ({ workflow, client_id, input }) => {
        try {
          const output = await workflowEngine.run({
            workflow,
            client_id,
            input,
          });
          if (!output.ok) {
            return {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify(output) }],
            };
          }
          return jsonToolResult(output);
        } catch (err) {
          return formatToolError(err);
        }
      },
    );
  }

  return server;
}

export async function registerMcpRoutes(
  app: FastifyInstance,
  options: McpRoutesOptions,
): Promise<void> {
  const {
    deviceManager,
    workflowEngine,
    workflowDefinitions,
    adminApiKey,
    isShuttingDown = () => false,
  } = options;

  const verifyReadyAndAuth = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<boolean> => {
    if (isShuttingDown()) {
      await reply.code(503).send({
        jsonrpc: '2.0',
        error: {
          code: -32003,
          message: 'Server is shutting down',
        },
        id: null,
      });
      return false;
    }

    const token = extractBearerToken(request.headers.authorization);
    if (!timingSafeTokenEqual(token, adminApiKey)) {
      await reply.code(401).send({
        jsonrpc: '2.0',
        error: {
          code: -32001,
          message: 'Unauthorized: missing or invalid Bearer token',
        },
        id: null,
      });
      return false;
    }
    return true;
  };

  app.post('/mcp', async (request, reply) => {
    const ok = await verifyReadyAndAuth(request, reply);
    if (!ok) return;

    const mcpServer = createMcpServer(deviceManager, workflowEngine, workflowDefinitions);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    const cleanup = (): void => {
      transport.close().catch(() => {});
      mcpServer.close().catch(() => {});
    };

    reply.raw.once('close', cleanup);

    try {
      await mcpServer.connect(transport);
      reply.hijack();
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch (err) {
      cleanup();
      if (!reply.raw.headersSent) {
        reply.raw.statusCode = 500;
        reply.raw.setHeader('Content-Type', 'application/json');
        reply.raw.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : 'Internal MCP server error',
            },
            id: null,
          }),
        );
      }
    }
  });

  const handleUnsupportedStatelessMethod = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> => {
    const ok = await verifyReadyAndAuth(request, reply);
    if (!ok) return;
    await reply.code(405).send({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Method not allowed on stateless MCP endpoint.',
      },
      id: null,
    });
  };

  app.get('/mcp', handleUnsupportedStatelessMethod);
  app.delete('/mcp', handleUnsupportedStatelessMethod);
}
