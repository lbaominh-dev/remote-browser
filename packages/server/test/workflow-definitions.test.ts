import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createServer } from '../src/app.ts';

test('dashboard API and MCP save definitions in the same persistent workflow library', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'rbp-definitions-'));
  const adminApiKey = 'test-admin-key';
  const headers = { Authorization: `Bearer ${adminApiKey}` };
  const startServer = () => createServer({
    config: { host: '127.0.0.1', port: 0, adminApiKey, dataDir, dbPath: path.join(dataDir, 'hub.db') },
    logger: false,
    startScheduler: false,
    startZombieSweep: false,
  });

  const platform = await startServer();
  t.after(async () => {
    await platform.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const { address } = await platform.start();

  const definition = {
    name: 'Tra cứu đơn hàng',
    description: 'Help desk demo',
    steps: [
      { action: 'navigate', params: { url: 'https://example.com/orders' } },
      { action: 'type', params: { selector: '#order-id', text: 'Đơn 123' } },
      { action: 'click', params: { selector: '#lookup' } },
      { action: 'snapshot', params: {} },
    ],
  };
  const apiRequest = { method: 'POST', url: '/api/workflows', payload: definition } as const;
  assert.equal((await platform.app.inject(apiRequest)).statusCode, 401);
  assert.equal((await platform.app.inject({ method: 'GET', url: '/api/workflows' })).statusCode, 401);
  const created = await platform.app.inject({ ...apiRequest, headers });
  assert.equal(created.statusCode, 201, created.body);
  const viaDashboard = created.json().data;
  assert.equal(viaDashboard.name, definition.name);
  assert.deepEqual(viaDashboard.steps.map(({ action }: { action: string }) => action), [
    'navigate', 'type', 'click', 'snapshot',
  ]);
  assert.equal(viaDashboard.steps[1].params.text, 'Đơn 123');

  const invalid = await platform.app.inject({
    ...apiRequest,
    headers,
    payload: { ...definition, steps: [{ action: 'click', params: {} }] },
  });
  assert.equal(invalid.statusCode, 400);
  assert.deepEqual(invalid.json().error.details[0].path, ['steps', 0, 'params', 'selector']);

  const client = new Client({ name: 'workflow-definitions-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', address), { requestInit: { headers } });
  await client.connect(transport);
  let viaMcp;
  try {
    const badToolCall = await client.callTool({
      name: 'create_workflow',
      arguments: { name: 'Invalid', steps: [] },
    });
    assert.equal(badToolCall.isError, true);

    const result = await client.callTool({
      name: 'create_workflow',
      arguments: { name: 'Inspect demo', steps: [{ action: 'snapshot', params: {} }] },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.ok(Array.isArray(result.content));
    const content = result.content[0];
    assert.ok(content?.type === 'text');
    viaMcp = JSON.parse(content.text);
    assert.equal(viaMcp.name, 'Inspect demo');
    assert.notEqual(viaMcp.id, viaDashboard.id);
    assert.equal(platform.deviceManager.listClients().length, 0);
  } finally {
    await client.close();
  }

  await platform.close();
  const restarted = await startServer();
  try {
    const saved = await restarted.app.inject({ method: 'GET', url: '/api/workflows', headers });
    assert.equal(saved.statusCode, 200);
    assert.deepEqual(saved.json().data, [viaMcp, viaDashboard]);
  } finally {
    await restarted.close();
  }
});
