import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { after } from 'node:test';

interface MockWsInstance {
  url: string;
  readyState: number;
  sent: Array<Record<string, unknown>>;
  onopen: (() => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  triggerOpen(): void;
  triggerMessage(payload: Record<string, unknown>): void;
  triggerClose(code: number, reason?: string): void;
}

const storageData: Record<string, unknown> = {};
const alarmsCreated: Array<{ name: string; info: Record<string, unknown> }> = [];
const alarmListeners: Array<(alarm: { name: string }) => void> = [];
const messageListeners: Array<
  (msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean
> = [];
const installedListeners: Array<() => void> = [];
const startupListeners: Array<() => void> = [];
const debuggerDetachListeners: Array<(source: { tabId: number }, reason: string) => void> = [];
const debuggerEventListeners: Array<(source: { tabId: number }, method: string) => void> = [];

const attachedTabs = new Set<number>();
const attachCalls: number[] = [];
const detachCalls: number[] = [];
const cdpCalls: Array<{ tabId: number; method: string; params: Record<string, unknown> }> = [];

const wsInstances: MockWsInstance[] = [];

class MockWebSocket implements MockWsInstance {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  url: string;
  readyState: number = MockWebSocket.CONNECTING;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    wsInstances.push(this);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  triggerOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  triggerMessage(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  triggerClose(code: number, reason = ''): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }
}

const mockChrome = {
  storage: {
    local: {
      async get(keys: string[]) {
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (k in storageData) out[k] = storageData[k];
        }
        return out;
      },
      async set(items: Record<string, unknown>) {
        Object.assign(storageData, items);
      },
    },
  },
  alarms: {
    async get(name: string) {
      return alarmsCreated.find((a) => a.name === name) ?? null;
    },
    create(name: string, info: Record<string, unknown>) {
      alarmsCreated.push({ name, info });
    },
    onAlarm: {
      addListener(fn: (alarm: { name: string }) => void) {
        alarmListeners.push(fn);
      },
    },
  },
  debugger: {
    async attach({ tabId }: { tabId: number }) {
      attachCalls.push(tabId);
      attachedTabs.add(tabId);
    },
    async detach({ tabId }: { tabId: number }) {
      detachCalls.push(tabId);
      attachedTabs.delete(tabId);
    },
    async sendCommand(
      { tabId }: { tabId: number },
      method: string,
      params: Record<string, unknown> = {},
    ) {
      cdpCalls.push({ tabId, method, params });
      if (method === 'Page.captureScreenshot') {
        return { data: 'ZmFrZQ==' };
      }
      return {};
    },
    onDetach: {
      addListener(fn: (source: { tabId: number }, reason: string) => void) {
        debuggerDetachListeners.push(fn);
      },
    },
    onEvent: {
      addListener(fn: (source: { tabId: number }, method: string) => void) {
        debuggerEventListeners.push(fn);
      },
      removeListener(fn: (source: { tabId: number }, method: string) => void) {
        const idx = debuggerEventListeners.indexOf(fn);
        if (idx >= 0) debuggerEventListeners.splice(idx, 1);
      },
    },
  },
  tabs: {
    async query() {
      return [{ id: 55, url: 'https://www.facebook.com/', title: 'Facebook' }];
    },
    async get(tabId: number) {
      return { id: tabId, url: 'https://www.facebook.com/', title: 'Facebook' };
    },
    onRemoved: {
      addListener() {},
    },
    onUpdated: {
      addListener() {},
    },
  },
  runtime: {
    getManifest() {
      return { version: '0.2.0' };
    },
    async sendMessage() {
      return undefined;
    },
    onMessage: {
      addListener(
        fn: (msg: unknown, sender: unknown, sendResponse: (res: unknown) => void) => boolean,
      ) {
        messageListeners.push(fn);
      },
    },
    onInstalled: {
      addListener(fn: () => void) {
        installedListeners.push(fn);
      },
    },
    onStartup: {
      addListener(fn: () => void) {
        startupListeners.push(fn);
      },
    },
  },
};

function dispatchPopupMessage(type: string, payload?: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const listener = messageListeners[0];
    assert.ok(listener, 'Expected runtime.onMessage listener');
    listener({ type, payload }, {}, (res) => resolve(res as Record<string, unknown>));
  });
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

// Install mocks before importing background.js
const originalWebSocket = globalThis.WebSocket;
(globalThis as unknown as Record<string, unknown>).chrome = mockChrome;
(globalThis as unknown as Record<string, unknown>).WebSocket = MockWebSocket;

type BackgroundModule = {
  WATCHDOG_ALARM_NAME: string;
  DEBUGGER_GRACE_PERIOD_MS: number;
  buildWebSocketUrl: () => string;
  checkDebuggerGracePeriod: () => Promise<void>;
  detachForGracePeriod: () => Promise<void>;
  getPublicStatus: () => Record<string, unknown>;
  __testState: Record<string, unknown>;
};

let bg: BackgroundModule;

after(async () => {
  // Disconnect to clear all timers (heartbeat, reconnect, grace period) so node --test exits cleanly.
  if (messageListeners.length > 0) {
    await dispatchPopupMessage('DISCONNECT');
  }
  (globalThis as unknown as Record<string, unknown>).WebSocket = originalWebSocket;
  delete (globalThis as unknown as Record<string, unknown>).chrome;
});

test('Extension manifest.json includes alarms permission alongside debugger, tabs, storage', async () => {
  const manifestUrl = new URL('../../extension/manifest.json', import.meta.url);
  const manifest = JSON.parse(await readFile(manifestUrl, 'utf8')) as {
    manifest_version: number;
    permissions: string[];
  };
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual([...manifest.permissions].sort(), ['alarms', 'debugger', 'storage', 'tabs']);
});

test('Extension connects to clean /ws URL without ?token=, authenticates via auth frame, and registers 30s alarm', async () => {
  bg = (await import(
    new URL('../../extension/background.js', import.meta.url).href
  )) as BackgroundModule;
  await flushMicrotasks();

  // Watchdog alarm must be created with 0.5 min period.
  assert.ok(
    alarmsCreated.some(
      (a) => a.name === bg.WATCHDOG_ALARM_NAME && a.info.periodInMinutes === 0.5,
    ),
    'Expected 0.5-minute watchdog alarm to be scheduled',
  );

  // Trigger CONNECT with accidental ?token= in URL -> must be stripped!
  await dispatchPopupMessage('CONNECT', {
    serverUrl: 'wss://hub.example.com/ws?token=leaked&clientId=old',
    pairingToken: 'secret-device-token-123',
    profileName: 'fb-hcm-01',
  });

  const ws = wsInstances.at(-1);
  assert.ok(ws, 'Expected WebSocket connection attempt');
  assert.equal(ws.url, 'wss://hub.example.com/ws');
  assert.equal(ws.url.includes('token='), false);
  assert.equal(bg.getPublicStatus().connectionState, 'connecting');

  // Open socket -> must send auth frame, stay 'connecting' until auth_ok!
  ws.triggerOpen();
  assert.equal(ws.sent.length, 1);
  assert.equal(ws.sent[0]?.type, 'auth');
  assert.equal(ws.sent[0]?.token, 'secret-device-token-123');
  assert.equal(bg.getPublicStatus().connectionState, 'connecting');

  // Receive auth_ok -> transitions to 'connected' and stores server deviceId/name.
  ws.triggerMessage({
    type: 'auth_ok',
    deviceId: 'dev-001',
    name: 'FB HCM 01',
    status: 'active',
  });
  await flushMicrotasks();

  const status = bg.getPublicStatus();
  assert.equal(status.connectionState, 'connected');
  assert.equal(status.deviceId, 'dev-001');
  assert.equal(status.deviceName, 'FB HCM 01');
  assert.equal(status.authHalted, false);
});

test('Close codes 1001 and 1006 schedule fast 2-6s reconnect; alarm wakes up to reconnect', async () => {
  const ws = wsInstances.at(-1)!;
  ws.triggerClose(1001, 'Server restart');
  await flushMicrotasks();

  assert.equal(bg.getPublicStatus().connectionState, 'disconnected');
  assert.equal(bg.getPublicStatus().authHalted, false);
  assert.ok(bg.__testState.reconnectTimer !== null, 'Expected fast reconnect timer for 1001');

  // Cancel timer as if SW had been suspended, then fire the 30s chrome.alarms watchdog!
  clearTimeout(bg.__testState.reconnectTimer as ReturnType<typeof setTimeout>);
  bg.__testState.reconnectTimer = null;

  const countBeforeAlarm = wsInstances.length;
  alarmListeners[0]?.({ name: bg.WATCHDOG_ALARM_NAME });
  await flushMicrotasks();

  assert.equal(wsInstances.length, countBeforeAlarm + 1, 'Expected alarm to trigger reconnect');

  // Verify 1006 also schedules fast reconnect without halting
  const ws2 = wsInstances.at(-1)!;
  ws2.triggerOpen();
  ws2.triggerMessage({ type: 'auth_ok', deviceId: 'dev-001', name: 'FB HCM 01', status: 'active' });
  await flushMicrotasks();

  ws2.triggerClose(1006, 'Abnormal closure');
  await flushMicrotasks();
  assert.equal(bg.getPublicStatus().authHalted, false);
  assert.ok(bg.__testState.reconnectTimer !== null, 'Expected fast reconnect timer for 1006');
  clearTimeout(bg.__testState.reconnectTimer as ReturnType<typeof setTimeout>);
  bg.__testState.reconnectTimer = null;
});

test('Close codes 4001 and 4002 halt auto-reconnect, persist error, and block alarm reconnects until manual CONNECT', async () => {
  // Connect cleanly first
  await dispatchPopupMessage('CONNECT', {
    serverUrl: 'wss://hub.example.com/ws',
    pairingToken: 'secret-device-token-123',
    profileName: 'fb-hcm-01',
  });
  const ws = wsInstances.at(-1)!;
  ws.triggerOpen();
  ws.triggerClose(4001, 'Token revoked');
  await flushMicrotasks();

  assert.equal(bg.getPublicStatus().authHalted, true);
  assert.equal(storageData.authHalted, true);
  assert.match(String(storageData.lastError), /4001/);
  assert.equal(bg.__testState.reconnectTimer, null);

  // Alarm MUST NOT reconnect while authHalted is true!
  const countBefore = wsInstances.length;
  alarmListeners[0]?.({ name: bg.WATCHDOG_ALARM_NAME });
  await flushMicrotasks();
  assert.equal(wsInstances.length, countBefore);

  // Manual CONNECT resets authHalted and reconnects; verify 4002 also halts cleanly.
  await dispatchPopupMessage('CONNECT', {
    serverUrl: 'wss://hub.example.com/ws',
    pairingToken: 'new-token-456',
    profileName: 'fb-hcm-01',
  });
  assert.equal(bg.getPublicStatus().authHalted, false);

  const ws2 = wsInstances.at(-1)!;
  ws2.triggerOpen();
  ws2.triggerMessage({ type: 'auth_ok', deviceId: 'dev-001', name: 'FB HCM 01', status: 'active' });
  await flushMicrotasks();

  ws2.triggerClose(4002, 'Replaced by new connection');
  await flushMicrotasks();
  assert.equal(bg.getPublicStatus().authHalted, true);
  assert.match(String(storageData.lastError), /4002/);
  assert.equal(bg.__testState.reconnectTimer, null);
});

test('Debugger 30s grace period detaches on prolonged disconnect and lazily re-attaches on next RPC command', async () => {
  // Reconnect & attach tab #55
  await dispatchPopupMessage('CONNECT', {
    serverUrl: 'wss://hub.example.com/ws',
    pairingToken: 'new-token-456',
    profileName: 'fb-hcm-01',
  });
  const ws = wsInstances.at(-1)!;
  ws.triggerOpen();
  ws.triggerMessage({ type: 'auth_ok', deviceId: 'dev-001', name: 'FB HCM 01', status: 'active' });
  await flushMicrotasks();

  await dispatchPopupMessage('ATTACH_ACTIVE_TAB');
  assert.equal(bg.getPublicStatus().attachedTabId, 55);
  assert.equal(attachedTabs.has(55), true);

  // Disconnect and simulate >30s elapsed -> grace period detaches debugger to clear debug banner.
  ws.triggerClose(1001, 'Server restart');
  await flushMicrotasks();
  clearTimeout(bg.__testState.reconnectTimer as ReturnType<typeof setTimeout>);
  bg.__testState.reconnectTimer = null;

  bg.__testState.disconnectedSince = Date.now() - (bg.DEBUGGER_GRACE_PERIOD_MS + 5_000);
  await bg.checkDebuggerGracePeriod();

  assert.equal(bg.getPublicStatus().attachedTabId, null);
  assert.equal(bg.getPublicStatus().detachedForGracePeriod, true);
  assert.equal(bg.getPublicStatus().lastAttachedTabId, 55);
  assert.equal(attachedTabs.has(55), false);
  assert.ok(detachCalls.includes(55), 'Expected chrome.debugger.detach to be called for grace period');

  // Server returns -> alarm reconnects -> authenticate -> incoming RPC command lazily re-attaches tab #55!
  const attachCountBefore = attachCalls.length;
  alarmListeners[0]?.({ name: bg.WATCHDOG_ALARM_NAME });
  await flushMicrotasks();

  const wsReconnected = wsInstances.at(-1)!;
  wsReconnected.triggerOpen();
  wsReconnected.triggerMessage({
    type: 'auth_ok',
    deviceId: 'dev-001',
    name: 'FB HCM 01',
    status: 'active',
  });
  await flushMicrotasks();

  // Still lazily detached until an RPC command arrives.
  assert.equal(bg.getPublicStatus().attachedTabId, null);
  assert.equal(bg.getPublicStatus().detachedForGracePeriod, true);

  // Send RPC command (screenshot) -> must lazily re-attach tab #55 and succeed!
  wsReconnected.triggerMessage({ id: 'rpc-lazy-1', action: 'screenshot', params: { format: 'png' } });
  await flushMicrotasks();

  assert.equal(attachCalls.length, attachCountBefore + 1);
  assert.equal(bg.getPublicStatus().attachedTabId, 55);
  assert.equal(bg.getPublicStatus().detachedForGracePeriod, false);

  const rpcReply = wsReconnected.sent.find((m) => m.id === 'rpc-lazy-1');
  assert.ok(rpcReply, 'Expected RPC reply after lazy re-attach');
  assert.equal(rpcReply.ok, true);
});
