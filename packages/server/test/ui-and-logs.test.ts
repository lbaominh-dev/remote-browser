import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { WebSocket } from 'ws';
import {
  ACTIVITY_CATEGORIES,
  ACTIVITY_LEVELS,
  ACTIVITY_STATUSES,
  WORKFLOW_NAMES,
} from '../../shared/src/index.ts';
import type { ActivityLogRecord } from '../../shared/src/index.ts';
import { createServer } from '../src/app.ts';
import { ActivityLogStore } from '../src/db/activity-log.ts';
import { openHubDatabase } from '../src/db/database.ts';

const ADMIN_KEY = 'ui-logs-admin-secret';
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';

let tempDir: string;

before(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'rbp-ui-logs-'));
});

after(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 1. ActivityLogStore persistence, filtering, pagination (before_id), and subscribers
test('ActivityLogStore persists records, supports all filters & before_id pagination, and notifies subscribers', () => {
  const db = openHubDatabase(':memory:');
  const store = new ActivityLogStore(db);

  const received: ActivityLogRecord[] = [];
  const unsubscribe = store.subscribe((rec) => received.push(rec));

  const r1 = store.record({
    category: ACTIVITY_CATEGORIES.DEVICE,
    device_id: 'dev-a',
    action: 'device_created',
    summary: 'Created device Alpha',
    details: { name: 'Alpha' },
  });
  const r2 = store.record({
    level: ACTIVITY_LEVELS.WARN,
    category: ACTIVITY_CATEGORIES.AUTH,
    action: 'ws_auth_rejected',
    status: ACTIVITY_STATUSES.ERROR,
    summary: 'Invalid pairing token rejected',
  });
  const r3 = store.record({
    level: ACTIVITY_LEVELS.ERROR,
    category: ACTIVITY_CATEGORIES.COMMAND,
    device_id: 'dev-a',
    action: 'navigate',
    status: ACTIVITY_STATUSES.ERROR,
    duration_ms: 420,
    summary: 'navigate failed: timeout on facebook',
  });
  const r4 = store.record({
    category: ACTIVITY_CATEGORIES.WORKFLOW,
    device_id: 'dev-b',
    action: 'fb_warmup_feed',
    status: ACTIVITY_STATUSES.HALTED,
    level: ACTIVITY_LEVELS.WARN,
    duration_ms: 910,
    summary: 'fb_warmup_feed halted (CHECKPOINT)',
  });

  assert.ok(r1 && r2 && r3 && r4);
  assert.equal(received.length, 4);
  unsubscribe();

  store.record({
    category: ACTIVITY_CATEGORIES.SYSTEM,
    action: 'server_boot',
    summary: 'System booted',
  });
  assert.equal(received.length, 4, 'Unsubscribed listener must not receive subsequent events');

  // Newest-first ordering
  const all = store.list();
  assert.equal(all.length, 5);
  assert.equal(all[0]?.action, 'server_boot');
  assert.equal(all[4]?.id, r1.id);

  // Filters
  assert.equal(store.list({ device_id: 'dev-a' }).length, 2);
  assert.equal(store.list({ category: ACTIVITY_CATEGORIES.AUTH }).length, 1);
  assert.equal(store.list({ level: ACTIVITY_LEVELS.ERROR }).length, 1);
  assert.equal(store.list({ status: ACTIVITY_STATUSES.HALTED }).length, 1);
  assert.equal(store.list({ search: 'facebook' }).length, 1);

  // Cursor pagination (before_id)
  const older = store.list({ before_id: r3.id });
  assert.deepEqual(
    older.map((x) => x.id),
    [r2.id, r1.id],
  );

  db.close();
});

// 2. End-to-end auto-instrumentation across Device CRUD, WS Auth/Lifecycle, Commands, Workflows
test('Platform events auto-instrument into SQLite activity_logs without leaking tokens or base64 blobs', async () => {
  const platform = await createServer({
    logger: false,
    startZombieSweep: false,
    startScheduler: false,
    workflowSleep: async () => {},
    workflowRetryDelayMs: 0,
    config: {
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      dataDir: tempDir,
      adminApiKey: ADMIN_KEY,
    },
  });
  const { port } = await platform.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  const authHeaders = {
    Authorization: `Bearer ${ADMIN_KEY}`,
    'Content-Type': 'application/json',
  };

  try {
    // Create device
    const createRes = await fetch(`${baseUrl}/api/devices`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: 'dev-log-1', name: 'Logger Device', tags: ['obs'] }),
    });
    const created = (await createRes.json()) as {
      data: { device: { id: string }; pairing_token: string };
    };
    const token = created.data.pairing_token;

    // Update device
    await fetch(`${baseUrl}/api/devices/dev-log-1`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ max_actions_per_hour: 9 }),
    });

    // Trigger an auth rejection (invalid token)
    await new Promise<void>((resolve) => {
      const badWs = new WebSocket(wsUrl);
      badWs.once('open', () => badWs.send(JSON.stringify({ type: 'auth', token: 'wrong-secret' })));
      badWs.once('close', () => resolve());
    });

    // Connect valid WS extension
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once('error', reject);
      ws.once('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
      const onMsg = (raw: WebSocket.RawData): void => {
        const m = JSON.parse(raw.toString('utf8')) as { type?: string };
        if (m.type === 'auth_ok') {
          ws.off('message', onMsg);
          resolve();
        }
      };
      ws.on('message', onMsg);
    });

    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString('utf8')) as {
        id?: string;
        action?: string;
        params?: Record<string, unknown>;
      };
      if (!m.id || !m.action) return;
      if (m.action === 'navigate') {
        ws.send(JSON.stringify({ id: m.id, ok: true, data: { url: m.params?.url, title: 'FB' } }));
      } else if (m.action === 'screenshot') {
        ws.send(JSON.stringify({ id: m.id, ok: true, data: { format: 'png', data: SAMPLE_PNG_BASE64 } }));
      } else if (m.action === 'snapshot') {
        ws.send(
          JSON.stringify({
            id: m.id,
            ok: true,
            data: {
              url: 'https://www.facebook.com/',
              title: 'Facebook',
              viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
              bodyTextExcerpt: 'Feed',
              posts: [],
              elements: [],
            },
          }),
        );
      } else if (m.action === 'scroll') {
        ws.send(JSON.stringify({ id: m.id, ok: true, data: { scrolled: true, steps: 1, totalDeltaY: 400 } }));
      }
    });

    // Run atomic commands (navigate + screenshot)
    await fetch(`${baseUrl}/api/clients/dev-log-1/navigate`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ url: 'https://www.facebook.com/' }),
    });
    await fetch(`${baseUrl}/api/clients/dev-log-1/screenshot`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ format: 'png' }),
    });

    // Run workflow
    await fetch(`${baseUrl}/api/workflows/run`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        workflow: WORKFLOW_NAMES.FB_WARMUP_FEED,
        client_id: 'dev-log-1',
        input: { warmup_seconds: 2 },
      }),
    });

    // Rotate & revoke device
    await fetch(`${baseUrl}/api/devices/dev-log-1/rotate-token`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    await fetch(`${baseUrl}/api/devices/dev-log-1/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    ws.close();
    await sleep(30);

    // Fetch GET /api/logs
    const logsRes = await fetch(`${baseUrl}/api/logs?limit=100`, {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    assert.equal(logsRes.status, 200);
    const logsJson = (await logsRes.json()) as { ok: boolean; data: ActivityLogRecord[] };
    assert.equal(logsJson.ok, true);

    const actions = new Set(logsJson.data.map((r) => r.action));
    assert.ok(actions.has('server_boot'));
    assert.ok(actions.has('device_created'));
    assert.ok(actions.has('device_updated'));
    assert.ok(actions.has('ws_auth_rejected'));
    assert.ok(actions.has('ws_connected'));
    assert.ok(actions.has('navigate'));
    assert.ok(actions.has('screenshot'));
    assert.ok(actions.has('fb_warmup_feed'));
    assert.ok(actions.has('token_rotated'));
    assert.ok(actions.has('device_revoked'));

    // Security & storage hygiene: NEVER store pairing token or base64 image data in activity_logs!
    const serializedAll = JSON.stringify(logsJson.data);
    assert.equal(serializedAll.includes(token), false, 'Pairing token must NEVER appear in logs');
    assert.equal(
      serializedAll.includes(SAMPLE_PNG_BASE64),
      false,
      'Screenshot base64 blob must NEVER be stored in activity_logs',
    );
  } finally {
    await platform.shutdown();
  }
});

// 3. GET /api/logs/stream SSE enforces Bearer auth and streams live events
test('GET /api/logs/stream enforces Bearer auth, streams live SSE activity events, and closes cleanly', async () => {
  const platform = await createServer({
    logger: false,
    startZombieSweep: false,
    startScheduler: false,
    config: {
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      dataDir: tempDir,
      adminApiKey: ADMIN_KEY,
    },
  });
  const { port } = await platform.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Unauthenticated -> 401
    const unauth = await fetch(`${baseUrl}/api/logs/stream`);
    assert.equal(unauth.status, 401);

    const abort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/logs/stream`, {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      signal: abort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/i);
    assert.ok(sseRes.body);

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();

    // Read initial ": connected" comment frame
    const firstChunk = await reader.read();
    assert.match(decoder.decode(firstChunk.value), /: connected/);

    // Trigger a live event via POST /api/devices
    const createPromise = fetch(`${baseUrl}/api/devices`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ id: 'dev-sse-1', name: 'SSE Live Device' }),
    });

    const eventChunk = await reader.read();
    await createPromise;

    const text = decoder.decode(eventChunk.value);
    assert.match(text, /event: activity/);
    const dataLine = text
      .split('\n')
      .find((line) => line.startsWith('data:'))
      ?.slice(5)
      .trim();
    assert.ok(dataLine);
    const parsed = JSON.parse(dataLine) as ActivityLogRecord;
    assert.equal(parsed.action, 'device_created');
    assert.equal(parsed.device_id, 'dev-sse-1');

    abort.abort();
    await reader.cancel().catch(() => {});
  } finally {
    await platform.shutdown();
  }
});

// 4. GET /api/screenshots/:filename serves PNG, blocks path traversal, 404 on missing
test('GET /api/screenshots/:filename serves PNGs, blocks path traversal, and returns 404 on missing files', async () => {
  const screenshotsDir = path.join(tempDir, 'screenshots');
  await mkdir(screenshotsDir, { recursive: true });
  const pngFile = 'dev-1_2026-11-27_TIMEOUT.png';
  await writeFile(path.join(screenshotsDir, pngFile), Buffer.from(SAMPLE_PNG_BASE64, 'base64'));

  const platform = await createServer({
    logger: false,
    startZombieSweep: false,
    startScheduler: false,
    config: {
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      dataDir: tempDir,
      adminApiKey: ADMIN_KEY,
    },
  });
  const { port } = await platform.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Valid PNG fetch
    const okRes = await fetch(`${baseUrl}/api/screenshots/${pngFile}`, {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('content-type'), 'image/png');
    const buf = Buffer.from(await okRes.arrayBuffer());
    assert.deepEqual(Array.from(buf.subarray(0, 4)), [0x89, 0x50, 0x4e, 0x47]);

    // Missing file -> 404
    const notFound = await fetch(`${baseUrl}/api/screenshots/nonexistent.png`, {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    assert.equal(notFound.status, 404);

    // Path traversal attempt (encoded ../) -> 400
    const traversal = await fetch(`${baseUrl}/api/screenshots/..%2Fhub.db`, {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    assert.equal(traversal.status, 400);

    // Non-PNG extension -> 400
    const nonPng = await fetch(`${baseUrl}/api/screenshots/secret.txt`, {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    assert.equal(nonPng.status, 400);
  } finally {
    await platform.shutdown();
  }
});

// 5. GET / and GET /admin serve self-contained dashboard HTML
test('GET / and GET /admin serve 200 text/html self-contained dashboard with no external CDNs', async () => {
  const platform = await createServer({
    logger: false,
    startZombieSweep: false,
    startScheduler: false,
    config: {
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      dataDir: tempDir,
      adminApiKey: ADMIN_KEY,
    },
  });
  const { port } = await platform.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    for (const route of ['/', '/admin']) {
      const res = await fetch(`${baseUrl}${route}`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /text\/html/i);
      const html = await res.text();
      assert.match(html, /Remote Browser Platform/);
      assert.match(html, /\/api\/devices/);
      assert.match(html, /\/api\/logs\/stream/);
      assert.equal(/https?:\/\/(cdn|unpkg|cdnjs|fonts\.googleapis)/i.test(html), false);
    }
  } finally {
    await platform.shutdown();
  }
});
