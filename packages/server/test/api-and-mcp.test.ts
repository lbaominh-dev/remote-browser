import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { WebSocket } from 'ws';
import { ERROR_CODES } from '../../shared/src/index.ts';
import { createServer } from '../src/app.ts';
import type { PlatformServer } from '../src/app.ts';

const ADMIN_API_KEY = 'test-admin-secret-key';
const CLIENT_ID = 'ext-fb-01';
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';

let platform: PlatformServer;
let baseUrl: string;
let wsBaseUrl: string;
let pairingToken: string;
let extensionWs: WebSocket;
const receivedCommands: Array<{ id: string; action: string; params: Record<string, unknown> }> = [];

function connectSimulatedExtension(token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBaseUrl}/ws`);
    let resolved = false;

    ws.once('error', (err) => {
      if (!resolved) reject(err);
    });

    ws.once('open', () => {
      ws.send(
        JSON.stringify({
          type: 'auth',
          token,
          meta: {
            profileName: 'fb-marketing-01',
            extensionVersion: '0.1.0',
          },
        }),
      );
    });

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      if (msg.type === 'auth_ok') {
        ws.send(
          JSON.stringify({
            type: 'status',
            attachedTabId: 101,
            debuggerAttached: true,
            url: 'https://www.facebook.com/',
            title: 'Facebook',
          }),
        );
        if (!resolved) {
          resolved = true;
          resolve(ws);
        }
        return;
      }

      if (msg.type === 'pong') {
        return;
      }

      if (typeof msg.id === 'string' && typeof msg.action === 'string') {
        const params = (msg.params ?? {}) as Record<string, unknown>;
        receivedCommands.push({ id: msg.id, action: msg.action, params });

        if (msg.action === 'click' && params.ai_id === 'ai-missing') {
          ws.send(
            JSON.stringify({
              id: msg.id,
              ok: false,
              error: {
                code: ERROR_CODES.ELEMENT_NOT_FOUND,
                message: 'Element not found for ai_id="ai-missing"',
              },
            }),
          );
          return;
        }

        if (msg.action === 'click' && params.ai_id === 'ai-detached') {
          ws.send(
            JSON.stringify({
              id: msg.id,
              ok: false,
              error: {
                code: ERROR_CODES.DEBUGGER_DETACHED,
                message: 'Debugger detached',
              },
            }),
          );
          return;
        }

        let data: unknown;
        switch (msg.action) {
          case 'navigate':
            data = { url: params.url, title: 'Facebook Group', frameId: 'F1' };
            break;
          case 'snapshot':
            data = {
              url: 'https://www.facebook.com/groups/example',
              title: 'Facebook Group',
              viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
              bodyTextExcerpt: 'Group Feed Post 1',
              posts: [
                {
                  ai_id: 'ai-1',
                  author: 'Minh Tran',
                  permalink: 'https://www.facebook.com/groups/example/posts/999',
                  text: 'Chào cả nhà, ai dùng Node 24 chưa?',
                  interactiveElements: [
                    {
                      ai_id: 'ai-2',
                      tag: 'div',
                      role: 'textbox',
                      ariaLabel: 'Write a comment...',
                      contentEditable: true,
                      rect: { x: 100, y: 300, width: 400, height: 36 },
                    },
                  ],
                },
              ],
              elements: [],
            };
            break;
          case 'click':
            data = { clicked: true, x: 250, y: 318, button: params.button, clickCount: params.clickCount };
            break;
          case 'type':
            data = {
              typed: true,
              textEcho: params.text,
              length: Array.from(String(params.text ?? '')).length,
              humanize: params.humanize,
            };
            break;
          case 'scroll':
            data = { scrolled: true, steps: params.steps, totalDeltaY: Number(params.steps) * Number(params.deltaY) };
            break;
          case 'press_key':
            data = { pressed: true, key: params.key, modifiers: params.modifiers ?? [] };
            break;
          case 'screenshot':
            data = { format: params.format ?? 'png', data: SAMPLE_PNG_BASE64 };
            break;
          default:
            data = {};
        }

        ws.send(JSON.stringify({ id: msg.id, ok: true, data }));
      }
    });
  });
}

async function apiFetch(
  path: string,
  init: RequestInit = {},
  includeAuth = true,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers = new Headers(init.headers);
  if (includeAuth) {
    headers.set('Authorization', `Bearer ${ADMIN_API_KEY}`);
  }
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await fetch(`${baseUrl}${path}`, { ...init, headers });
  const body = (await response.json()) as Record<string, unknown>;
  return { status: response.status, body };
}

before(async () => {
  platform = await createServer({
    logger: false,
    startZombieSweep: false,
    startScheduler: false,
    config: {
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      adminApiKey: ADMIN_API_KEY,
      commandTimeoutMs: 5_000,
    },
  });
  const { port } = await platform.start();
  baseUrl = `http://127.0.0.1:${port}`;
  wsBaseUrl = `ws://127.0.0.1:${port}`;

  const created = platform.deviceManager.createDevice({
    id: CLIENT_ID,
    name: 'fb-marketing-01',
    tags: ['fb', 'vn'],
  });
  pairingToken = created.pairing_token;

  extensionWs = await connectSimulatedExtension(pairingToken);
  await new Promise((resolve) => setTimeout(resolve, 40));
});

after(async () => {
  if (extensionWs && extensionWs.readyState === WebSocket.OPEN) {
    extensionWs.close();
  }
  await platform.shutdown();
});

test('GET /health is unauthenticated and reports connected client count', async () => {
  const { status, body } = await apiFetch('/health', {}, false);
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.clients, 1);
  assert.equal(body.devices, 1);
  assert.equal(typeof body.uptimeSec, 'number');
});

test('WebSocket enforces secure auth frame (rejects ?token= in URL and closes 4001 on bad token)', async () => {
  // Query-string token must be rejected with HTTP 400.
  await assert.rejects(
    () =>
      new Promise<void>((resolve, reject) => {
        const queryTokenWs = new WebSocket(`${wsBaseUrl}/ws?token=leak-in-url`);
        queryTokenWs.once('open', () => {
          queryTokenWs.close();
          resolve();
        });
        queryTokenWs.once('unexpected-response', (_req, res) => {
          reject(new Error(`HTTP_${res.statusCode}`));
        });
        queryTokenWs.once('error', reject);
      }),
    /HTTP_400/,
  );

  // Invalid token in auth frame must close with code 4001.
  const closeCode = await new Promise<number>((resolve) => {
    const badAuthWs = new WebSocket(`${wsBaseUrl}/ws`);
    badAuthWs.once('open', () => {
      badAuthWs.send(JSON.stringify({ type: 'auth', token: 'invalid-token' }));
    });
    badAuthWs.once('close', (code) => resolve(code));
  });
  assert.equal(closeCode, 4001);

  // Verify heartbeat ping/pong on the live extension socket.
  const pongPromise = new Promise<Record<string, unknown>>((resolve) => {
    const onMsg = (raw: WebSocket.RawData): void => {
      const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      if (parsed.type === 'pong') {
        extensionWs.off('message', onMsg);
        resolve(parsed);
      }
    };
    extensionWs.on('message', onMsg);
  });
  extensionWs.send(JSON.stringify({ type: 'ping', ts: 987654 }));
  const pong = await pongPromise;
  assert.deepEqual(pong, { type: 'pong', ts: 987654 });
});

test('REST API enforces Bearer auth, parameter validation, and standardized error mapping', async () => {
  const unauth = await apiFetch('/api/clients', {}, false);
  assert.equal(unauth.status, 401);

  const badNav = await apiFetch(`/api/clients/${CLIENT_ID}/navigate`, {
    method: 'POST',
    body: JSON.stringify({ url: 'not-a-valid-url' }),
  });
  assert.equal(badNav.status, 400);
  assert.equal((badNav.body.error as Record<string, unknown>).code, 'INVALID_PARAMS');

  const offline = await apiFetch('/api/clients/non-existent/snapshot', {
    method: 'POST',
    body: JSON.stringify({}),
  });
  assert.equal(offline.status, 503);
  assert.equal((offline.body.error as Record<string, unknown>).code, ERROR_CODES.CLIENT_OFFLINE);

  const notFound = await apiFetch(`/api/clients/${CLIENT_ID}/click`, {
    method: 'POST',
    body: JSON.stringify({ ai_id: 'ai-missing' }),
  });
  assert.equal(notFound.status, 404);
  assert.equal((notFound.body.error as Record<string, unknown>).code, ERROR_CODES.ELEMENT_NOT_FOUND);

  const detached = await apiFetch(`/api/clients/${CLIENT_ID}/click`, {
    method: 'POST',
    body: JSON.stringify({ ai_id: 'ai-detached' }),
  });
  assert.equal(detached.status, 409);
  assert.equal((detached.body.error as Record<string, unknown>).code, ERROR_CODES.DEBUGGER_DETACHED);
});

test('All 8 REST endpoints execute full simulated Facebook workflow including Vietnamese UTF-8', async () => {
  // 1. GET /api/clients
  const clientsRes = await apiFetch('/api/clients');
  assert.equal(clientsRes.status, 200);
  assert.equal(clientsRes.body.ok, true);
  const clients = clientsRes.body.data as Array<Record<string, unknown>>;
  assert.equal(clients.length, 1);
  assert.equal(clients[0]?.clientId, CLIENT_ID);
  assert.equal(clients[0]?.profileName, 'fb-marketing-01');
  assert.equal(clients[0]?.debuggerAttached, true);

  // 2. POST /api/clients/:id/navigate
  const navRes = await apiFetch(`/api/clients/${CLIENT_ID}/navigate`, {
    method: 'POST',
    body: JSON.stringify({ url: 'https://www.facebook.com/groups/example' }),
  });
  assert.equal(navRes.status, 200);
  assert.equal((navRes.body.data as Record<string, unknown>).url, 'https://www.facebook.com/groups/example');

  // 3. POST /api/clients/:id/snapshot
  const snapRes = await apiFetch(`/api/clients/${CLIENT_ID}/snapshot`, {
    method: 'POST',
    body: JSON.stringify({ includeInteractive: true, maxPosts: 10 }),
  });
  assert.equal(snapRes.status, 200);
  const snapData = snapRes.body.data as { posts: Array<{ ai_id: string }> };
  assert.equal(snapData.posts[0]?.ai_id, 'ai-1');

  // 4. POST /api/clients/:id/scroll
  const scrollRes = await apiFetch(`/api/clients/${CLIENT_ID}/scroll`, {
    method: 'POST',
    body: JSON.stringify({ steps: 2, deltaY: 400 }),
  });
  assert.equal(scrollRes.status, 200);
  assert.equal((scrollRes.body.data as Record<string, unknown>).scrolled, true);

  // 5. POST /api/clients/:id/click
  const clickRes = await apiFetch(`/api/clients/${CLIENT_ID}/click`, {
    method: 'POST',
    body: JSON.stringify({ ai_id: 'ai-2' }),
  });
  assert.equal(clickRes.status, 200);
  assert.equal((clickRes.body.data as Record<string, unknown>).clicked, true);

  // 6. POST /api/clients/:id/type (Vietnamese diacritics + emoji)
  const vietnameseText = 'Xin chào mọi người! Bài viết rất hay 🚀';
  const typeRes = await apiFetch(`/api/clients/${CLIENT_ID}/type`, {
    method: 'POST',
    body: JSON.stringify({ ai_id: 'ai-2', text: vietnameseText, humanize: true }),
  });
  assert.equal(typeRes.status, 200);
  assert.equal((typeRes.body.data as Record<string, unknown>).textEcho, vietnameseText);

  // 7. POST /api/clients/:id/press-key
  const keyRes = await apiFetch(`/api/clients/${CLIENT_ID}/press-key`, {
    method: 'POST',
    body: JSON.stringify({ key: 'Enter' }),
  });
  assert.equal(keyRes.status, 200);
  assert.equal((keyRes.body.data as Record<string, unknown>).key, 'Enter');

  // 8. POST /api/clients/:id/screenshot
  const shotRes = await apiFetch(`/api/clients/${CLIENT_ID}/screenshot`, {
    method: 'POST',
    body: JSON.stringify({ format: 'png' }),
  });
  assert.equal(shotRes.status, 200);
  assert.equal((shotRes.body.data as Record<string, unknown>).data, SAMPLE_PNG_BASE64);
});

test('MCP Streamable HTTP /mcp enforces Bearer auth, lists tools, and executes tools end-to-end', async () => {
  const unauthRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(unauthRes.status, 401);

  const client = new Client({ name: 'test-mcp-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${ADMIN_API_KEY}`,
      },
    },
  });

  await client.connect(transport);

  try {
    const toolsList = await client.listTools();
    const toolNames = toolsList.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      'click',
      'create_workflow',
      'list_clients',
      'list_devices',
      'navigate',
      'press_key',
      'run_workflow',
      'screenshot',
      'scroll',
      'snapshot',
      'type',
    ]);

    // list_clients
    const listResult = await client.callTool({ name: 'list_clients', arguments: {} });
    assert.notEqual(listResult.isError, true);
    const listContent = listResult.content as Array<{ type: string; text?: string }>;
    const parsedClients = JSON.parse(listContent[0]?.text ?? '[]') as Array<{ clientId: string }>;
    assert.equal(parsedClients[0]?.clientId, CLIENT_ID);

    // navigate
    const navResult = await client.callTool({
      name: 'navigate',
      arguments: { clientId: CLIENT_ID, url: 'https://www.facebook.com/groups/mcp-test' },
    });
    assert.notEqual(navResult.isError, true);
    const navContent = navResult.content as Array<{ type: string; text?: string }>;
    assert.equal(
      (JSON.parse(navContent[0]?.text ?? '{}') as { url: string }).url,
      'https://www.facebook.com/groups/mcp-test',
    );

    // snapshot
    const snapResult = await client.callTool({
      name: 'snapshot',
      arguments: { clientId: CLIENT_ID },
    });
    assert.notEqual(snapResult.isError, true);
    const snapContent = snapResult.content as Array<{ type: string; text?: string }>;
    assert.equal(
      (JSON.parse(snapContent[0]?.text ?? '{}') as { posts: Array<{ ai_id: string }> }).posts[0]
        ?.ai_id,
      'ai-1',
    );

    // type (Vietnamese UTF-8)
    const typeResult = await client.callTool({
      name: 'type',
      arguments: {
        clientId: CLIENT_ID,
        ai_id: 'ai-2',
        text: 'Cảm ơn bạn đã chia sẻ!',
      },
    });
    assert.notEqual(typeResult.isError, true);
    const typeContent = typeResult.content as Array<{ type: string; text?: string }>;
    assert.equal(
      (JSON.parse(typeContent[0]?.text ?? '{}') as { textEcho: string }).textEcho,
      'Cảm ơn bạn đã chia sẻ!',
    );

    // screenshot (must return MCP image content block)
    const shotResult = await client.callTool({
      name: 'screenshot',
      arguments: { clientId: CLIENT_ID, format: 'png' },
    });
    assert.notEqual(shotResult.isError, true);
    const shotContent = shotResult.content as Array<{
      type: string;
      data?: string;
      mimeType?: string;
      text?: string;
    }>;
    assert.equal(shotContent[0]?.type, 'image');
    assert.equal(shotContent[0]?.mimeType, 'image/png');
    assert.equal(shotContent[0]?.data, SAMPLE_PNG_BASE64);

    // Error propagation for offline client
    const errResult = await client.callTool({
      name: 'snapshot',
      arguments: { clientId: 'offline-client' },
    });
    assert.equal(errResult.isError, true);
    const errContent = errResult.content as Array<{ type: string; text?: string }>;
    const errJson = JSON.parse(errContent[0]?.text ?? '{}') as { error: { code: string } };
    assert.equal(errJson.error.code, ERROR_CODES.CLIENT_OFFLINE);
  } finally {
    await client.close();
  }
});
