import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { WebSocket } from 'ws';
import {
  ANOMALY_TYPES,
  DEVICE_DB_STATUSES,
  DEVICE_RUNTIME_STATES,
  JOB_STAGES,
  JOB_STATUSES,
  WORKFLOW_NAMES,
} from '../../shared/src/index.ts';
import { createServer } from '../src/app.ts';
import { openHubDatabase } from '../src/db/database.ts';
import { JobStore } from '../src/jobs/job-store.ts';
import { JobScheduler } from '../src/jobs/scheduler.ts';
import { DeviceManager, hashPairingToken } from '../src/ws/device-manager.ts';
import type { ClientSocket } from '../src/ws/device-manager.ts';
import { WorkflowEngine } from '../src/workflows/index.ts';

const ADMIN_KEY = 'device-admin-secret';
let tempDir: string;

before(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'rbp-device-resilience-'));
});

after(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connectAndAuthWs(
  wsUrl: string,
  token: string,
  meta?: Record<string, unknown>,
): Promise<{ ws: WebSocket; authOk: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.once('error', reject);
    ws.once('open', () => {
      ws.send(JSON.stringify({ type: 'auth', token, meta }));
    });
    const onMessage = (raw: WebSocket.RawData): void => {
      const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      if (msg.type === 'auth_ok') {
        ws.off('message', onMessage);
        resolve({ ws, authOk: msg });
      }
    };
    ws.on('message', onMessage);
    ws.once('close', (code, reason) => {
      reject(new Error(`WS_CLOSED_${code}_${reason.toString('utf8')}`));
    });
  });
}

// 1. SQLite WAL persistence + full Device Management REST CRUD + rotate/revoke/delete
test('SQLite WAL persistence, SHA-256 token hashing, Device REST CRUD, filtering, rotate, revoke, delete', async () => {
  const dbPath = path.join(tempDir, 'hub-crud.db');
  const platform = await createServer({
    logger: false,
    startZombieSweep: false,
    startScheduler: false,
    config: {
      host: '127.0.0.1',
      port: 0,
      dbPath,
      dataDir: tempDir,
      adminApiKey: ADMIN_KEY,
    },
  });
  const { port } = await platform.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  const req = async (p: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${ADMIN_KEY}`);
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const res = await fetch(`${baseUrl}${p}`, { ...init, headers });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  try {
    // Verify SQLite WAL mode is enabled.
    const walRow = platform.db.sqlite.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    assert.equal(walRow.journal_mode.toLowerCase(), 'wal');

    // POST /api/devices
    const create1 = await req('/api/devices', {
      method: 'POST',
      body: JSON.stringify({
        id: 'dev-hcm-01',
        name: 'FB HCM 01',
        tags: ['hcm', 'sales'],
        max_actions_per_hour: 8,
      }),
    });
    assert.equal(create1.status, 201);
    const created1 = create1.body.data as {
      device: Record<string, unknown>;
      pairing_token: string;
    };
    assert.equal(created1.device.id, 'dev-hcm-01');
    assert.equal(created1.device.state, DEVICE_RUNTIME_STATES.OFFLINE);
    assert.equal('token_hash' in created1.device, false);
    assert.equal(created1.pairing_token.length, 64);

    // Verify DB stores ONLY SHA-256 hash, never plaintext token.
    const dbRow = platform.db.sqlite
      .prepare('SELECT token_hash FROM devices WHERE id = ?')
      .get('dev-hcm-01') as { token_hash: string };
    assert.equal(dbRow.token_hash, hashPairingToken(created1.pairing_token));
    assert.notEqual(dbRow.token_hash, created1.pairing_token);

    // Create second device (remains offline).
    const create2 = await req('/api/devices', {
      method: 'POST',
      body: JSON.stringify({
        id: 'dev-hn-02',
        name: 'FB HN 02',
        tags: ['hn', 'marketing'],
      }),
    });
    assert.equal(create2.status, 201);

    // Connect device 1 over WS with auth frame.
    const { ws: ws1, authOk } = await connectAndAuthWs(wsUrl, created1.pairing_token, {
      chromeVersion: '132.0',
      os: 'macOS',
    });
    assert.equal(authOk.deviceId, 'dev-hcm-01');
    assert.equal(authOk.name, 'FB HCM 01');
    assert.equal(authOk.status, DEVICE_DB_STATUSES.ACTIVE);

    // GET /api/devices filtering (all, only_online, tag, state)
    const allRes = await req('/api/devices');
    assert.equal((allRes.body.data as unknown[]).length, 2);

    const onlineRes = await req('/api/devices?only_online=true');
    const onlineList = onlineRes.body.data as Array<{ id: string; state: string }>;
    assert.equal(onlineList.length, 1);
    assert.equal(onlineList[0]?.id, 'dev-hcm-01');
    assert.equal(onlineList[0]?.state, DEVICE_RUNTIME_STATES.ONLINE_IDLE);

    const tagRes = await req('/api/devices?tag=hn');
    const tagList = tagRes.body.data as Array<{ id: string; state: string }>;
    assert.equal(tagList.length, 1);
    assert.equal(tagList[0]?.id, 'dev-hn-02');
    assert.equal(tagList[0]?.state, DEVICE_RUNTIME_STATES.OFFLINE);

    // PATCH /api/devices/:id -> pause & unpause + clear flag
    const pausedRes = await req('/api/devices/dev-hcm-01', {
      method: 'PATCH',
      body: JSON.stringify({ status: 'paused', max_actions_per_hour: 12 }),
    });
    assert.equal(pausedRes.status, 200);
    assert.equal((pausedRes.body.data as { state: string }).state, DEVICE_RUNTIME_STATES.PAUSED);
    assert.equal((pausedRes.body.data as { max_actions_per_hour: number }).max_actions_per_hour, 12);

    // Flag in SQLite, verify state='flagged', then clear via PATCH { clear_flag: true }
    platform.deviceManager.flagDevice('dev-hcm-01', {
      type: ANOMALY_TYPES.CHECKPOINT,
      reason: 'Checkpoint test',
    });
    assert.equal(platform.deviceManager.getDevice('dev-hcm-01')?.state, DEVICE_RUNTIME_STATES.FLAGGED);

    const clearedRes = await req('/api/devices/dev-hcm-01', {
      method: 'PATCH',
      body: JSON.stringify({ clear_flag: true }),
    });
    assert.equal(clearedRes.status, 200);
    assert.equal(
      (clearedRes.body.data as { state: string }).state,
      DEVICE_RUNTIME_STATES.ONLINE_IDLE,
    );

    // POST /api/devices/:id/rotate-token -> closes old WS with 4001, old token rejected, new accepted
    const ws1Closed = new Promise<number>((resolve) => ws1.once('close', (code) => resolve(code)));
    const rotateRes = await req('/api/devices/dev-hcm-01/rotate-token', { method: 'POST' });
    assert.equal(rotateRes.status, 200);
    assert.equal(await ws1Closed, 4001);

    const rotatedToken = (rotateRes.body.data as { pairing_token: string }).pairing_token;
    assert.notEqual(rotatedToken, created1.pairing_token);

    // Old token rejected with 4001
    await assert.rejects(
      () => connectAndAuthWs(wsUrl, created1.pairing_token),
      /WS_CLOSED_4001/,
    );

    // New token works!
    const { ws: ws1Rotated } = await connectAndAuthWs(wsUrl, rotatedToken);

    // POST /api/devices/:id/revoke -> closes active WS with 4001 and blocks reconnect
    const ws1RevokedClosed = new Promise<number>((resolve) =>
      ws1Rotated.once('close', (code) => resolve(code)),
    );
    const revokeRes = await req('/api/devices/dev-hcm-01/revoke', { method: 'POST' });
    assert.equal(revokeRes.status, 200);
    assert.equal((revokeRes.body.data as { state: string }).state, DEVICE_RUNTIME_STATES.REVOKED);
    assert.equal(await ws1RevokedClosed, 4001);

    await assert.rejects(() => connectAndAuthWs(wsUrl, rotatedToken), /WS_CLOSED_4001/);

    // DELETE /api/devices/:id
    const delRes = await req('/api/devices/dev-hn-02', { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal(platform.deviceManager.getDevice('dev-hn-02'), null);
  } finally {
    await platform.shutdown();
  }

  // Reopen SQLite file to verify persistence survived shutdown/restart!
  const reopenedDb = openHubDatabase(dbPath);
  try {
    const dm2 = new DeviceManager({ db: reopenedDb });
    const persisted = dm2.getDevice('dev-hcm-01');
    assert.ok(persisted);
    assert.equal(persisted.status, DEVICE_DB_STATUSES.REVOKED);
    assert.equal(dm2.getDevice('dev-hn-02'), null);
  } finally {
    reopenedDb.close();
  }
});

// 2. Secure WS auth timeout (closes 4001 when client does not send auth frame within timeout)
test('WebSocket closes with 4001 if auth frame is not sent within authTimeoutMs', async () => {
  const platform = await createServer({
    logger: false,
    startZombieSweep: false,
    startScheduler: false,
    config: {
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      adminApiKey: ADMIN_KEY,
      wsAuthTimeoutMs: 100,
    },
  });
  const { port } = await platform.start();

  try {
    const closeCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.once('close', (code) => resolve(code));
    });
    assert.equal(closeCode, 4001);
  } finally {
    await platform.shutdown();
  }
});

// 3. Connection Hygiene: Duplicate socket replacement (4002) & Zombie sweep (terminate > 45s)
test('Connection hygiene replaces duplicate sockets with 4002 and zombie sweep terminates stale sockets', async () => {
  const db = openHubDatabase(':memory:');
  const dm = new DeviceManager({ db, zombieStaleMs: 45_000 });
  const { device } = dm.createDevice({ id: 'dev-hygiene', name: 'Hygiene Device' });

  let terminated = false;
  let closedCode: number | undefined;

  const makeMockSocket = (): ClientSocket => ({
    readyState: WebSocket.OPEN,
    send: () => {},
    close: (code?: number) => {
      closedCode = code;
    },
    terminate: () => {
      terminated = true;
    },
  });

  const sock1 = makeMockSocket();
  const sock2 = makeMockSocket();

  dm.registerSession(device.id, sock1);
  assert.equal(dm.getDevice(device.id)?.state, DEVICE_RUNTIME_STATES.ONLINE_IDLE);

  // Duplicate connection closes old socket with 4002
  dm.registerSession(device.id, sock2);
  assert.equal(closedCode, 4002);

  // Zombie sweep evicts and calls terminate() when stale > 45s
  const evictedNotYet = dm.sweepZombieSessions(Date.now() + 20_000);
  assert.deepEqual(evictedNotYet, []);
  assert.equal(terminated, false);

  const evictedNow = dm.sweepZombieSessions(Date.now() + 50_000);
  assert.deepEqual(evictedNow, [device.id]);
  assert.equal(terminated, true);
  assert.equal(dm.getDevice(device.id)?.state, DEVICE_RUNTIME_STATES.OFFLINE);

  db.close();
});

// 4. MCP list_devices(tag?, only_online?)
test('MCP list_devices returns compact filtered device objects', async () => {
  const platform = await createServer({
    logger: false,
    startZombieSweep: false,
    startScheduler: false,
    config: {
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      adminApiKey: ADMIN_KEY,
    },
  });
  const { port } = await platform.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  const d1 = platform.deviceManager.createDevice({
    id: 'dev-mcp-1',
    name: 'MCP Online',
    tags: ['vip', 'hcm'],
    max_actions_per_hour: 10,
  });
  platform.deviceManager.createDevice({
    id: 'dev-mcp-2',
    name: 'MCP Offline',
    tags: ['vip', 'hn'],
  });

  const { ws } = await connectAndAuthWs(`ws://127.0.0.1:${port}/ws`, d1.pairing_token);
  ws.send(
    JSON.stringify({
      type: 'status',
      attachedTabId: 9,
      debuggerAttached: true,
      url: 'https://www.facebook.com/groups/vip',
      title: 'VIP Group',
    }),
  );
  await sleep(30);

  const client = new Client({ name: 'mcp-dev-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${ADMIN_KEY}` } },
  });
  await client.connect(transport);

  try {
    const res = await client.callTool({
      name: 'list_devices',
      arguments: { tag: 'vip', only_online: true },
    });
    assert.notEqual(res.isError, true);
    const text = (res.content as Array<{ text?: string }>)[0]?.text ?? '[]';
    const devices = JSON.parse(text) as Array<Record<string, unknown>>;
    assert.equal(devices.length, 1);
    assert.equal(devices[0]?.id, 'dev-mcp-1');
    assert.equal(devices[0]?.name, 'MCP Online');
    assert.equal(devices[0]?.state, DEVICE_RUNTIME_STATES.ONLINE_IDLE);
    assert.equal(devices[0]?.attached_tab_url, 'https://www.facebook.com/groups/vip');
    assert.equal(devices[0]?.max_actions_per_hour, 10);
    assert.equal('token_hash' in (devices[0] ?? {}), false);
  } finally {
    await client.close();
    ws.close();
    await platform.shutdown();
  }
});

// 5. Graceful Shutdown: 503 for new REST/MCP, drains active in-flight command, closes WS with 1001, closes SQLite
test('Graceful shutdown returns 503 to new REST/MCP, drains in-flight command, closes WS 1001, closes DB', async () => {
  const platform = await createServer({
    logger: false,
    startZombieSweep: false,
    startScheduler: false,
    config: {
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      adminApiKey: ADMIN_KEY,
      shutdownDrainTimeoutMs: 5_000,
    },
  });
  const { port } = await platform.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  const { device, pairing_token } = platform.deviceManager.createDevice({
    id: 'dev-drain',
    name: 'Drain Device',
  });
  const { ws } = await connectAndAuthWs(`ws://127.0.0.1:${port}/ws`, pairing_token);

  // Hold the command response for 120ms so shutdown must drain it!
  let commandFinished = false;
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString('utf8')) as { id?: string; action?: string };
    if (msg.id && msg.action === 'press_key') {
      setTimeout(() => {
        commandFinished = true;
        ws.send(JSON.stringify({ id: msg.id, ok: true, data: { pressed: true } }));
      }, 120);
    }
  });

  const wsClosePromise = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
  });

  // Start in-flight command.
  const inFlightPromise = platform.deviceManager.pressKey(device.id, { key: 'Enter' });
  await sleep(20);

  // Begin graceful shutdown while command is in-flight!
  const shutdownPromise = platform.shutdown();

  // New REST and MCP requests during shutdown MUST receive 503 Service Unavailable.
  const rest503 = await fetch(`${baseUrl}/api/devices`, {
    headers: { Authorization: `Bearer ${ADMIN_KEY}` },
  });
  assert.equal(rest503.status, 503);

  const mcp503 = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ADMIN_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(mcp503.status, 503);

  // In-flight command should complete cleanly BEFORE WS closes with 1001.
  const cmdResult = (await inFlightPromise) as { pressed: boolean };
  assert.equal(cmdResult.pressed, true);
  assert.equal(commandFinished, true);

  await shutdownPromise;

  const closeInfo = await wsClosePromise;
  assert.equal(closeInfo.code, 1001);
  assert.equal(closeInfo.reason, 'Server restart');
  assert.equal(platform.db.isClosed(), true);
});

// 6. Startup Crash Recovery & Grace Window
test('JobStore.recoverStuckJobs handles warmup/searching vs submitting and JobScheduler honors startupGraceMs', async () => {
  const db = openHubDatabase(':memory:');
  const jobStore = new JobStore(db);

  const jWarmup = jobStore.createJob({
    id: 'job-warmup',
    device_id: 'dev-1',
    workflow: WORKFLOW_NAMES.FB_WARMUP_FEED,
    payload: { warmup_seconds: 1 },
  });
  jobStore.markRunning(jWarmup.id, 'dev-1', JOB_STAGES.WARMUP);

  const jSearch = jobStore.createJob({
    id: 'job-search',
    device_id: 'dev-1',
    workflow: WORKFLOW_NAMES.FB_SEARCH_POSTS,
    payload: { keyword: 'test', max_scrolls: 1 },
  });
  jobStore.markRunning(jSearch.id, 'dev-1', JOB_STAGES.SEARCHING);

  const jSubmit = jobStore.createJob({
    id: 'job-submit',
    device_id: 'dev-1',
    workflow: WORKFLOW_NAMES.FB_COMMENT_ON_POST,
    payload: { post_url: 'https://www.facebook.com/posts/1', comment_text: 'Hi' },
  });
  jobStore.markRunning(jSubmit.id, 'dev-1', JOB_STAGES.SUBMITTING);

  const recovery = jobStore.recoverStuckJobs();
  assert.deepEqual(recovery, { requeued: 2, failedSubmitting: 1 });

  assert.equal(jobStore.getJob('job-warmup')?.status, JOB_STATUSES.PENDING);
  assert.equal(jobStore.getJob('job-warmup')?.stage, null);
  assert.equal(jobStore.getJob('job-search')?.status, JOB_STATUSES.PENDING);
  assert.equal(jobStore.getJob('job-search')?.stage, null);

  // Submitting job MUST be failed (never requeued) with exact reason.
  assert.equal(jobStore.getJob('job-submit')?.status, JOB_STATUSES.FAILED);
  assert.equal(jobStore.getJob('job-submit')?.error_reason, 'SERVER_CRASHED_DURING_SUBMIT');

  // Verify JobScheduler grace window delays polling activation until startupGraceMs expires.
  const dm = new DeviceManager({ db });
  const engine = new WorkflowEngine({
    clientManager: dm,
    screenshotsDir: path.join(tempDir, 'screenshots'),
    sleep: async () => {},
    retryDelayMs: 0,
  });

  const scheduler = new JobScheduler({
    jobStore,
    deviceManager: dm,
    workflowEngine: engine,
    startupGraceMs: 80,
    pollIntervalMs: 500,
  });

  scheduler.start();
  assert.equal(scheduler.isInGraceWindow(), true);
  assert.equal(scheduler.isActive(), false);

  await sleep(110);
  assert.equal(scheduler.isInGraceWindow(), false);
  assert.equal(scheduler.isActive(), true);

  scheduler.stop();
  assert.equal(scheduler.isActive(), false);
  db.close();
});

// 7. Polish verification: JobScheduler per-device concurrency guard, target_tag routing, auth meta init, revoked immutability
test('JobScheduler prevents double-dispatch to same device, routes by target_tag, and DeviceManager protects revoked status', async () => {
  const db = openHubDatabase(':memory:');
  const dm = new DeviceManager({ db });
  const jobStore = new JobStore(db);

  const dSales = dm.createDevice({ id: 'dev-sales', name: 'Sales 1', tags: ['sales'] });
  const dMkt = dm.createDevice({ id: 'dev-mkt', name: 'Mkt 1', tags: ['marketing'] });

  // Revoked device status must be immutable via updateDevice.
  dm.revokeDevice(dMkt.device.id);
  assert.throws(
    () => dm.updateDevice(dMkt.device.id, { status: DEVICE_DB_STATUSES.ACTIVE }),
    /DEVICE_REVOKED_IMMUTABLE/,
  );

  // Register live session with attached tab metadata on auth frame -> immediately visible on getDevice().
  const sockSales: ClientSocket = {
    readyState: WebSocket.OPEN,
    send: () => {},
    close: () => {},
  };
  dm.registerSession(dSales.device.id, sockSales, {
    attachedTabId: 88,
    debuggerAttached: true,
    url: 'https://www.facebook.com/groups/sales',
    title: 'Sales Group',
  });

  const view = dm.getDevice(dSales.device.id);
  assert.equal(view?.debugger_attached, true);
  assert.equal(view?.attached_tab_id, 88);
  assert.equal(view?.attached_tab_url, 'https://www.facebook.com/groups/sales');

  // Create two due pending jobs targeting tag 'sales' (only 1 online_idle device with 'sales')
  // and one job targeting tag 'marketing' (0 online_idle devices).
  jobStore.createJob({
    id: 'job-tag-1',
    device_id: null,
    workflow: WORKFLOW_NAMES.FB_WARMUP_FEED,
    payload: { warmup_seconds: 1, target_tag: 'sales' },
  });
  jobStore.createJob({
    id: 'job-tag-2',
    device_id: null,
    workflow: WORKFLOW_NAMES.FB_WARMUP_FEED,
    payload: { warmup_seconds: 1, target_tag: 'sales' },
  });
  jobStore.createJob({
    id: 'job-tag-3',
    device_id: null,
    workflow: WORKFLOW_NAMES.FB_WARMUP_FEED,
    payload: { warmup_seconds: 1, target_tag: 'marketing' },
  });

  const engine = new WorkflowEngine({
    clientManager: dm,
    screenshotsDir: path.join(tempDir, 'screenshots'),
    sleep: async () => {},
    retryDelayMs: 0,
  });

  const scheduler = new JobScheduler({
    jobStore,
    deviceManager: dm,
    workflowEngine: engine,
    startupGraceMs: 0,
    pollIntervalMs: 60_000,
  });

  // Start activates immediately (startupGraceMs: 0) and runs one tick.
  scheduler.start();
  await sleep(20);

  // Only ONE job should have been dispatched to dev-sales; job-tag-2 must remain pending (not double-assigned),
  // and job-tag-3 (marketing) must remain pending.
  assert.equal(jobStore.getJob('job-tag-1')?.status, JOB_STATUSES.RUNNING);
  assert.equal(jobStore.getJob('job-tag-1')?.device_id, 'dev-sales');
  assert.equal(jobStore.getJob('job-tag-2')?.status, JOB_STATUSES.PENDING);
  assert.equal(jobStore.getJob('job-tag-3')?.status, JOB_STATUSES.PENDING);

  scheduler.stop();
  dm.closeAllForShutdown();
  await sleep(10);
  db.close();
});
