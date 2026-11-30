import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocket } from 'ws';
import { ERROR_CODES, PlatformError, isPlatformError } from '../../shared/src/index.ts';
import { ClientManager } from '../src/ws/client-manager.ts';
import type { ClientSocket } from '../src/ws/client-manager.ts';

class MockSocket implements ClientSocket {
  readyState: number = WebSocket.OPEN;
  sent: Array<Record<string, unknown>> = [];
  closedWith: { code?: number; reason?: string } | null = null;

  send(data: string): void {
    if (this.readyState !== WebSocket.OPEN) {
      throw new Error('Socket is not open');
    }
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code?: number, reason?: string): void {
    this.readyState = WebSocket.CLOSED;
    this.closedWith = { code, reason };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('ClientManager enforces strict FIFO sequential Client Lock ordering', async () => {
  const manager = new ClientManager({ defaultTimeoutMs: 5_000 });
  const socket = new MockSocket();
  manager.registerClient('client-1', socket);

  const executionOrder: string[] = [];

  const p1 = manager
    .navigate('client-1', { url: 'https://example.com/1' })
    .then((res) => {
      executionOrder.push('cmd1');
      return res;
    });
  const p2 = manager.snapshot('client-1', {}).then((res) => {
    executionOrder.push('cmd2');
    return res;
  });
  const p3 = manager.click('client-1', { ai_id: 'ai-5' }).then((res) => {
    executionOrder.push('cmd3');
    return res;
  });

  // Only the first command should have been dispatched over the socket!
  assert.equal(socket.sent.length, 1);
  assert.equal(socket.sent[0]?.action, 'navigate');
  assert.equal(manager.getClient('client-1')?.status, 'busy');

  // Complete cmd1 -> cmd2 should immediately dispatch.
  manager.handleMessage(
    'client-1',
    socket,
    JSON.stringify({ id: socket.sent[0]?.id, ok: true, data: { url: 'https://example.com/1' } }),
  );
  await p1;

  assert.equal(socket.sent.length, 2);
  assert.equal(socket.sent[1]?.action, 'snapshot');

  // Complete cmd2 -> cmd3 should immediately dispatch.
  manager.handleMessage(
    'client-1',
    socket,
    JSON.stringify({
      id: socket.sent[1]?.id,
      ok: true,
      data: { url: 'https://example.com/1', title: 'Test', viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 }, bodyTextExcerpt: '', posts: [], elements: [] },
    }),
  );
  await p2;

  assert.equal(socket.sent.length, 3);
  assert.equal(socket.sent[2]?.action, 'click');

  // Complete cmd3 -> client returns to idle.
  manager.handleMessage(
    'client-1',
    socket,
    JSON.stringify({ id: socket.sent[2]?.id, ok: true, data: { clicked: true } }),
  );
  await p3;

  assert.deepEqual(executionOrder, ['cmd1', 'cmd2', 'cmd3']);
  assert.equal(manager.getClient('client-1')?.status, 'idle');
  manager.closeAll();
});

test('ClientManager rejects with CLIENT_BUSY when failIfBusy is enabled', async () => {
  const manager = new ClientManager({ defaultTimeoutMs: 5_000 });
  const socket = new MockSocket();
  manager.registerClient('client-busy', socket);

  const first = manager.scroll('client-busy', { steps: 2 });
  assert.equal(socket.sent.length, 1);

  await assert.rejects(
    () => manager.click('client-busy', { ai_id: 'ai-1' }, { failIfBusy: true }),
    (err: unknown) => isPlatformError(err) && err.code === ERROR_CODES.CLIENT_BUSY,
  );

  manager.handleMessage(
    'client-busy',
    socket,
    JSON.stringify({ id: socket.sent[0]?.id, ok: true, data: { scrolled: true } }),
  );
  await first;
  manager.closeAll();
});

test('ClientManager times out stuck command with TIMEOUT and recovers queue', async () => {
  const manager = new ClientManager({ defaultTimeoutMs: 60 });
  const socket = new MockSocket();
  manager.registerClient('client-timeout', socket);

  const p1 = manager.click('client-timeout', { ai_id: 'ai-1' });
  const p2 = manager.pressKey('client-timeout', { key: 'Enter' });

  assert.equal(socket.sent.length, 1);
  assert.equal(socket.sent[0]?.action, 'click');

  await assert.rejects(
    () => p1,
    (err: unknown) => isPlatformError(err) && err.code === ERROR_CODES.TIMEOUT,
  );

  // Second command must automatically drain after first times out!
  assert.equal(socket.sent.length, 2);
  assert.equal(socket.sent[1]?.action, 'press_key');

  manager.handleMessage(
    'client-timeout',
    socket,
    JSON.stringify({ id: socket.sent[1]?.id, ok: true, data: { pressed: true } }),
  );
  const res2 = (await p2) as { pressed: boolean };
  assert.equal(res2.pressed, true);
  assert.equal(manager.getClient('client-timeout')?.status, 'idle');
  manager.closeAll();
});

test('ClientManager rejects active and queued commands with CLIENT_OFFLINE on disconnect', async () => {
  const manager = new ClientManager({ defaultTimeoutMs: 5_000 });
  const socket = new MockSocket();
  manager.registerClient('client-drop', socket);

  const p1 = manager.navigate('client-drop', { url: 'https://example.com' });
  const p2 = manager.snapshot('client-drop');

  manager.unregisterClient('client-drop', socket);

  await assert.rejects(
    () => p1,
    (err: unknown) => isPlatformError(err) && err.code === ERROR_CODES.CLIENT_OFFLINE,
  );
  await assert.rejects(
    () => p2,
    (err: unknown) => isPlatformError(err) && err.code === ERROR_CODES.CLIENT_OFFLINE,
  );
  assert.equal(manager.getClient('client-drop'), undefined);
  manager.closeAll();
});

test('ClientManager reconnect replacement protects new socket from stale close event', async () => {
  const manager = new ClientManager({ defaultTimeoutMs: 5_000 });
  const oldSocket = new MockSocket();
  const newSocket = new MockSocket();

  manager.registerClient('client-recon', oldSocket, { profileName: 'old' });
  const pendingOld = manager.scroll('client-recon', { steps: 1 });

  // Reconnect with same clientId.
  manager.registerClient('client-recon', newSocket, { profileName: 'new' });

  await assert.rejects(
    () => pendingOld,
    (err: unknown) => isPlatformError(err) && err.code === ERROR_CODES.CLIENT_OFFLINE,
  );
  assert.equal(oldSocket.closedWith?.code, 4002);

  // Delayed close event from old socket must NOT unregister newSocket.
  manager.unregisterClient('client-recon', oldSocket);
  assert.equal(manager.getClient('client-recon')?.profileName, 'new');

  // Commands now flow to newSocket cleanly.
  const pNew = manager.pressKey('client-recon', { key: 'Escape' });
  assert.equal(newSocket.sent.length, 1);
  manager.handleMessage(
    'client-recon',
    newSocket,
    JSON.stringify({ id: newSocket.sent[0]?.id, ok: true, data: { pressed: true } }),
  );
  await pNew;
  manager.closeAll();
});

test('ClientManager handles ping/pong, hello/status metadata, and stale heartbeat sweep', async () => {
  const manager = new ClientManager({ heartbeatTimeoutMs: 50 });
  const socket = new MockSocket();
  manager.registerClient('client-hb', socket);

  manager.handleMessage(
    'client-hb',
    socket,
    JSON.stringify({
      type: 'hello',
      clientId: 'client-hb',
      metadata: { profileName: 'fb-01', extensionVersion: '0.1.0', debuggerAttached: false },
    }),
  );

  manager.handleMessage(
    'client-hb',
    socket,
    JSON.stringify({
      type: 'status',
      attachedTabId: 77,
      url: 'https://www.facebook.com/',
      title: 'Facebook',
      debuggerAttached: true,
    }),
  );

  manager.handleMessage('client-hb', socket, JSON.stringify({ type: 'ping', ts: 123456 }));
  assert.deepEqual(socket.sent[0], { type: 'pong', ts: 123456 });

  const info = manager.getClient('client-hb');
  assert.equal(info?.profileName, 'fb-01');
  assert.equal(info?.attachedTabId, 77);
  assert.equal(info?.debuggerAttached, true);
  assert.equal(info?.currentUrl, 'https://www.facebook.com/');

  await sleep(70);
  const evicted = manager.sweepStaleClients();
  assert.deepEqual(evicted, ['client-hb']);
  assert.equal(manager.getClient('client-hb'), undefined);
  assert.equal(socket.closedWith?.code, 4000);

  // Verify PlatformError propagates from RPC error response as well.
  const socket2 = new MockSocket();
  manager.registerClient('client-err', socket2);
  const pErr = manager.click('client-err', { ai_id: 'ai-404' });
  manager.handleMessage(
    'client-err',
    socket2,
    JSON.stringify({
      id: socket2.sent[0]?.id,
      ok: false,
      error: { code: ERROR_CODES.ELEMENT_NOT_FOUND, message: 'Missing ai-404' },
    }),
  );
  await assert.rejects(
    () => pErr,
    (err: unknown) => err instanceof PlatformError && err.code === ERROR_CODES.ELEMENT_NOT_FOUND,
  );

  manager.closeAll();
});
