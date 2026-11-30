import { buildDomDistillerExpression } from './dom-distiller.js';

const CDP_VERSION = '1.3';
const HEARTBEAT_INTERVAL_MS = 20_000;
const HEARTBEAT_STALE_MS = 45_000;
const FAST_RECONNECT_MIN_MS = 2_000;
const FAST_RECONNECT_MAX_MS = 6_000;
const BASE_RECONNECT_DELAY_MS = 2_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const DEBUGGER_GRACE_PERIOD_MS = 30_000;
const WATCHDOG_ALARM_NAME = 'ws-reconnect-watchdog';
const WATCHDOG_PERIOD_MINUTES = 0.5;

const STORAGE_KEYS = [
  'serverUrl',
  'pairingToken',
  'profileName',
  'autoConnect',
  'deviceId',
  'deviceName',
  'authHalted',
  'lastError',
  'lastAttachedTabId',
  'detachedForGracePeriod',
];

const ERROR_CODES = {
  CLIENT_OFFLINE: 'CLIENT_OFFLINE',
  CLIENT_BUSY: 'CLIENT_BUSY',
  DEBUGGER_DETACHED: 'DEBUGGER_DETACHED',
  ELEMENT_NOT_FOUND: 'ELEMENT_NOT_FOUND',
  TIMEOUT: 'TIMEOUT',
  CDP_ERROR: 'CDP_ERROR',
};

const MODIFIER_BITS = {
  Alt: 1,
  Control: 2,
  Meta: 4,
  Shift: 8,
};

const SPECIAL_KEYS = {
  Enter: { keyCode: 13, code: 'Enter', text: '\r' },
  Tab: { keyCode: 9, code: 'Tab' },
  Escape: { keyCode: 27, code: 'Escape' },
  Backspace: { keyCode: 8, code: 'Backspace' },
  Delete: { keyCode: 46, code: 'Delete' },
  ArrowUp: { keyCode: 38, code: 'ArrowUp' },
  ArrowDown: { keyCode: 40, code: 'ArrowDown' },
  ArrowLeft: { keyCode: 37, code: 'ArrowLeft' },
  ArrowRight: { keyCode: 39, code: 'ArrowRight' },
  Home: { keyCode: 36, code: 'Home' },
  End: { keyCode: 35, code: 'End' },
  PageUp: { keyCode: 33, code: 'PageUp' },
  PageDown: { keyCode: 34, code: 'PageDown' },
  Space: { key: ' ', keyCode: 32, code: 'Space', text: ' ' },
  ' ': { key: ' ', keyCode: 32, code: 'Space', text: ' ' },
};

const state = {
  config: {
    serverUrl: 'ws://localhost:3000/ws',
    pairingToken: '',
    profileName: '',
    autoConnect: false,
  },
  connectionState: 'disconnected', // 'disconnected' | 'connecting' | 'connected'
  ws: null,
  authenticated: false,
  deviceId: null,
  deviceName: null,
  deviceStatus: null,
  manualDisconnect: false,
  authHalted: false,
  reconnectAttempts: 0,
  reconnectTimer: null,
  heartbeatTimer: null,
  debuggerGraceTimer: null,
  disconnectedSince: null,
  lastPongAt: null,
  lastError: null,
  attachedTabId: null,
  attachedTabUrl: '',
  attachedTabTitle: '',
  lastAttachedTabId: null,
  detachedForGracePeriod: false,
  detachingForGrace: false,
  activeAbortCallbacks: new Set(),
};

function createRpcError(code, message, details) {
  const err = new Error(message);
  err.rpcCode = code;
  if (details !== undefined) {
    err.rpcDetails = details;
  }
  return err;
}

function toRpcErrorPayload(err) {
  if (err && typeof err === 'object' && typeof err.rpcCode === 'string') {
    const payload = {
      code: err.rpcCode,
      message: err.message || err.rpcCode,
    };
    if (err.rpcDetails !== undefined) {
      payload.details = err.rpcDetails;
    }
    return payload;
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    code: ERROR_CODES.CDP_ERROR,
    message,
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomInt(min, max) {
  const low = Math.ceil(Math.min(min, max));
  const high = Math.floor(Math.max(min, max));
  return Math.floor(Math.random() * (high - low + 1)) + low;
}

function parseChromeVersion(ua) {
  if (!ua) return undefined;
  const match = /Chrome\/([0-9.]+)/i.exec(ua);
  return match?.[1];
}

function detectOs(platform, ua) {
  const combined = `${platform || ''} ${ua || ''}`;
  if (/Mac/i.test(combined)) return 'macOS';
  if (/Win/i.test(combined)) return 'Windows';
  if (/Linux/i.test(combined)) return 'Linux';
  if (/CrOS/i.test(combined)) return 'ChromeOS';
  return undefined;
}

async function loadConfig() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS);
  state.config = {
    serverUrl:
      typeof stored.serverUrl === 'string' && stored.serverUrl.trim()
        ? stored.serverUrl.trim()
        : 'ws://localhost:3000/ws',
    pairingToken: typeof stored.pairingToken === 'string' ? stored.pairingToken : '',
    profileName: typeof stored.profileName === 'string' ? stored.profileName.trim() : '',
    autoConnect: Boolean(stored.autoConnect),
  };

  if (typeof stored.deviceId === 'string' && stored.deviceId) {
    state.deviceId = stored.deviceId;
  }
  if (typeof stored.deviceName === 'string' && stored.deviceName) {
    state.deviceName = stored.deviceName;
  }
  if (typeof stored.authHalted === 'boolean') {
    state.authHalted = stored.authHalted;
  }
  if (typeof stored.lastError === 'string' || stored.lastError === null) {
    state.lastError = stored.lastError;
  }
  if (typeof stored.lastAttachedTabId === 'number') {
    state.lastAttachedTabId = stored.lastAttachedTabId;
  } else if (stored.lastAttachedTabId === null) {
    state.lastAttachedTabId = null;
  }
  if (typeof stored.detachedForGracePeriod === 'boolean') {
    state.detachedForGracePeriod = stored.detachedForGracePeriod;
  }

  return state.config;
}

async function persistFields(fields) {
  await chrome.storage.local.set(fields);
}

async function saveConfig(partial) {
  state.config = {
    ...state.config,
    ...partial,
  };
  await persistFields({
    serverUrl: state.config.serverUrl,
    pairingToken: state.config.pairingToken,
    profileName: state.config.profileName,
    autoConnect: state.config.autoConnect,
  });
}

function getPublicStatus() {
  return {
    connectionState: state.connectionState,
    authHalted: state.authHalted,
    deviceId: state.deviceId,
    deviceName: state.deviceName,
    deviceStatus: state.deviceStatus,
    config: {
      serverUrl: state.config.serverUrl,
      pairingToken: state.config.pairingToken,
      profileName: state.config.profileName,
      autoConnect: state.config.autoConnect,
    },
    attachedTabId: state.attachedTabId,
    attachedTabUrl: state.attachedTabUrl,
    attachedTabTitle: state.attachedTabTitle,
    debuggerAttached: state.attachedTabId !== null,
    detachedForGracePeriod: state.detachedForGracePeriod,
    lastAttachedTabId: state.lastAttachedTabId,
    lastPongAt: state.lastPongAt,
    lastError: state.lastError,
    reconnectAttempts: state.reconnectAttempts,
  };
}

function broadcastStatusToPopup() {
  try {
    const maybePromise = chrome.runtime.sendMessage({
      type: 'STATUS_UPDATE',
      status: getPublicStatus(),
    });
    if (maybePromise && typeof maybePromise.catch === 'function') {
      maybePromise.catch(() => {
        // Popup is not open; safe to ignore.
      });
    }
  } catch {
    // Safe to ignore when popup is closed.
  }
}

function sendWsJson(payload) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    return false;
  }
  try {
    state.ws.send(JSON.stringify(payload));
    return true;
  } catch (err) {
    state.lastError = err instanceof Error ? err.message : String(err);
    return false;
  }
}

function sendStatusFrame() {
  if (!state.authenticated) return;
  sendWsJson({
    type: 'status',
    attachedTabId: state.attachedTabId,
    url: state.attachedTabUrl || undefined,
    title: state.attachedTabTitle || undefined,
    debuggerAttached: state.attachedTabId !== null,
  });
}

function abortActiveCommands(code, message) {
  if (state.activeAbortCallbacks.size === 0) return;
  const callbacks = Array.from(state.activeAbortCallbacks);
  state.activeAbortCallbacks.clear();
  for (const abort of callbacks) {
    try {
      abort(createRpcError(code, message));
    } catch {
      // Ignore abort callback errors.
    }
  }
}

function clearDebuggerGraceTimer() {
  if (state.debuggerGraceTimer !== null) {
    clearTimeout(state.debuggerGraceTimer);
    state.debuggerGraceTimer = null;
  }
}

function clearTimers() {
  if (state.heartbeatTimer !== null) {
    clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = null;
  }
  if (state.reconnectTimer !== null) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
}

function startHeartbeat(ws) {
  if (state.heartbeatTimer !== null) {
    clearInterval(state.heartbeatTimer);
  }
  state.lastPongAt = Date.now();
  state.heartbeatTimer = setInterval(() => {
    if (state.ws !== ws || ws.readyState !== WebSocket.OPEN || !state.authenticated) {
      return;
    }
    const now = Date.now();
    if (state.lastPongAt !== null && now - state.lastPongAt > HEARTBEAT_STALE_MS) {
      state.lastError = 'Heartbeat timeout (>45s without pong); reconnecting';
      broadcastStatusToPopup();
      try {
        ws.close(4000, 'Heartbeat timeout');
      } catch {
        // Ignore close errors.
      }
      return;
    }
    sendWsJson({ type: 'ping', ts: now });
  }, HEARTBEAT_INTERVAL_MS);
}

/**
 * Security requirement: NEVER pass pairing token in WebSocket URL query string.
 * Strip any accidental token/clientId/name params so credentials only travel inside the WS auth frame.
 */
function buildWebSocketUrl() {
  const rawUrl = state.config.serverUrl.trim();
  if (!rawUrl) {
    throw new Error('Server URL is required');
  }
  const url = new URL(rawUrl);
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error('Server URL must use ws:// or wss:// protocol');
  }
  url.searchParams.delete('token');
  url.searchParams.delete('clientId');
  url.searchParams.delete('name');
  return url.toString();
}

function scheduleReconnect(customDelayMs) {
  if (state.manualDisconnect || state.authHalted) return;
  if (state.reconnectTimer !== null) {
    clearTimeout(state.reconnectTimer);
  }

  let waitMs;
  if (typeof customDelayMs === 'number') {
    waitMs = customDelayMs;
  } else {
    const exponentialDelay = Math.min(
      BASE_RECONNECT_DELAY_MS * Math.pow(2, state.reconnectAttempts),
      MAX_RECONNECT_DELAY_MS
    );
    waitMs = exponentialDelay + randomInt(0, 500);
    state.reconnectAttempts += 1;
  }

  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    if (!state.manualDisconnect && !state.authHalted) {
      connectWebSocket();
    }
  }, waitMs);
}

async function detachForGracePeriod() {
  clearDebuggerGraceTimer();
  if (state.connectionState === 'connected' || state.attachedTabId === null) {
    return;
  }
  const tabId = state.attachedTabId;
  state.detachingForGrace = true;
  state.lastAttachedTabId = tabId;
  state.detachedForGracePeriod = true;
  state.attachedTabId = null;

  await persistFields({
    lastAttachedTabId: tabId,
    detachedForGracePeriod: true,
  });

  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Tab may already be closed or detached.
  } finally {
    state.detachingForGrace = false;
  }

  broadcastStatusToPopup();
}

function startDebuggerGraceTimerIfNeeded() {
  if (state.attachedTabId === null) return;
  if (state.disconnectedSince === null) {
    state.disconnectedSince = Date.now();
  }
  if (state.debuggerGraceTimer !== null) return;
  state.debuggerGraceTimer = setTimeout(() => {
    void detachForGracePeriod();
  }, DEBUGGER_GRACE_PERIOD_MS);
}

async function checkDebuggerGracePeriod() {
  if (
    state.connectionState !== 'connected' &&
    state.attachedTabId !== null &&
    state.disconnectedSince !== null &&
    Date.now() - state.disconnectedSince >= DEBUGGER_GRACE_PERIOD_MS
  ) {
    await detachForGracePeriod();
  }
}

async function ensureWatchdogAlarm() {
  if (!chrome.alarms) return;
  try {
    const existing = await chrome.alarms.get(WATCHDOG_ALARM_NAME);
    if (!existing) {
      chrome.alarms.create(WATCHDOG_ALARM_NAME, {
        periodInMinutes: WATCHDOG_PERIOD_MINUTES,
      });
    }
  } catch {
    chrome.alarms.create(WATCHDOG_ALARM_NAME, {
      periodInMinutes: WATCHDOG_PERIOD_MINUTES,
    });
  }
}

function connectWebSocket() {
  clearTimers();
  state.manualDisconnect = false;

  if (state.authHalted) {
    broadcastStatusToPopup();
    return;
  }

  if (!state.config.pairingToken || !state.config.pairingToken.trim()) {
    state.connectionState = 'disconnected';
    state.lastError = 'Pairing token is required';
    broadcastStatusToPopup();
    return;
  }

  if (state.ws) {
    const oldWs = state.ws;
    state.ws = null;
    try {
      oldWs.onopen = null;
      oldWs.onmessage = null;
      oldWs.onerror = null;
      oldWs.onclose = null;
      oldWs.close(1000, 'Reconnecting');
    } catch {
      // Ignore old socket close errors.
    }
  }

  let wsUrl;
  try {
    wsUrl = buildWebSocketUrl();
  } catch (err) {
    state.connectionState = 'disconnected';
    state.lastError = err instanceof Error ? err.message : String(err);
    broadcastStatusToPopup();
    return;
  }

  state.connectionState = 'connecting';
  state.authenticated = false;
  broadcastStatusToPopup();

  let ws;
  try {
    ws = new WebSocket(wsUrl);
  } catch (err) {
    state.connectionState = 'disconnected';
    state.lastError = err instanceof Error ? err.message : String(err);
    broadcastStatusToPopup();
    scheduleReconnect(randomInt(FAST_RECONNECT_MIN_MS, FAST_RECONNECT_MAX_MS));
    return;
  }

  state.ws = ws;

  ws.onopen = () => {
    if (state.ws !== ws) return;
    const manifest = chrome.runtime.getManifest();
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
    const platform = typeof navigator !== 'undefined' ? navigator.platform : '';

    // Send secure auth frame (token is NEVER in the WS URL).
    sendWsJson({
      type: 'auth',
      token: state.config.pairingToken.trim(),
      meta: {
        profileName: state.config.profileName || undefined,
        userAgent: ua || undefined,
        chromeVersion: parseChromeVersion(ua),
        os: detectOs(platform, ua),
        extensionVersion: manifest.version,
        attachedTabId: state.attachedTabId,
        url: state.attachedTabUrl || undefined,
        title: state.attachedTabTitle || undefined,
        debuggerAttached: state.attachedTabId !== null,
      },
    });
  };

  ws.onmessage = (event) => {
    if (state.ws !== ws) return;
    void handleIncomingMessage(ws, event.data);
  };

  ws.onerror = () => {
    if (state.ws !== ws) return;
    state.lastError = 'WebSocket connection error';
    broadcastStatusToPopup();
  };

  ws.onclose = (event) => {
    if (state.ws !== ws) return;
    state.ws = null;
    state.authenticated = false;
    if (state.heartbeatTimer !== null) {
      clearInterval(state.heartbeatTimer);
      state.heartbeatTimer = null;
    }
    state.connectionState = 'disconnected';
    startDebuggerGraceTimerIfNeeded();

    const code = event?.code ?? 1006;
    const reason = typeof event?.reason === 'string' ? event.reason : '';

    if (code === 4001 || code === 4002) {
      // Fatal auth / duplicate connection error: halt auto-reconnect and persist error for popup.
      state.authHalted = true;
      state.lastError =
        code === 4001
          ? `Authentication failed or token revoked/rotated (4001)${reason ? `: ${reason}` : ''}`
          : `Disconnected: another session replaced this device (4002)${reason ? `: ${reason}` : ''}`;
      void persistFields({
        authHalted: true,
        lastError: state.lastError,
      });
      broadcastStatusToPopup();
      return;
    }

    if (!state.manualDisconnect) {
      if (code === 1001 || code === 1006) {
        state.lastError =
          code === 1001
            ? 'Server restarting (1001); reconnecting shortly...'
            : 'Connection lost (1006); reconnecting shortly...';
        broadcastStatusToPopup();
        scheduleReconnect(randomInt(FAST_RECONNECT_MIN_MS, FAST_RECONNECT_MAX_MS));
        return;
      }

      if (code !== 1000) {
        state.lastError = reason
          ? `Disconnected (${code}): ${reason}`
          : `Disconnected (code ${code})`;
        broadcastStatusToPopup();
        scheduleReconnect();
        return;
      }
    }

    broadcastStatusToPopup();
  };
}

function disconnectWebSocket() {
  state.manualDisconnect = true;
  state.authenticated = false;
  clearTimers();
  clearDebuggerGraceTimer();
  state.disconnectedSince = null;
  state.reconnectAttempts = 0;

  if (state.ws) {
    const ws = state.ws;
    state.ws = null;
    try {
      ws.close(1000, 'Manual disconnect');
    } catch {
      // Ignore close errors.
    }
  }
  state.connectionState = 'disconnected';
  broadcastStatusToPopup();
}

async function attachToTab(tabId) {
  if (state.attachedTabId !== null && state.attachedTabId !== tabId) {
    await detachDebugger();
  }

  if (state.attachedTabId === tabId) {
    return getPublicStatus();
  }

  await chrome.debugger.attach({ tabId }, CDP_VERSION);
  state.attachedTabId = tabId;
  state.lastAttachedTabId = tabId;
  state.detachedForGracePeriod = false;
  await persistFields({
    lastAttachedTabId: tabId,
    detachedForGracePeriod: false,
  });

  try {
    await cdpSend('Page.enable');
    await cdpSend('Runtime.enable');
    await cdpSend('DOM.enable');
    const tab = await chrome.tabs.get(tabId);
    state.attachedTabUrl = tab.url || '';
    state.attachedTabTitle = tab.title || '';
  } catch (err) {
    state.attachedTabId = null;
    state.attachedTabUrl = '';
    state.attachedTabTitle = '';
    try {
      await chrome.debugger.detach({ tabId });
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }

  state.lastError = null;
  sendStatusFrame();
  broadcastStatusToPopup();
  return getPublicStatus();
}

async function detachDebugger() {
  clearDebuggerGraceTimer();
  const tabId = state.attachedTabId;
  state.attachedTabId = null;
  state.attachedTabUrl = '';
  state.attachedTabTitle = '';
  state.detachedForGracePeriod = false;
  state.lastAttachedTabId = null;
  await persistFields({
    detachedForGracePeriod: false,
    lastAttachedTabId: null,
  });

  abortActiveCommands(ERROR_CODES.DEBUGGER_DETACHED, 'Debugger detached by user');

  if (tabId !== null) {
    try {
      await chrome.debugger.detach({ tabId });
    } catch {
      // Tab may already be closed or detached.
    }
  }

  sendStatusFrame();
  broadcastStatusToPopup();
  return getPublicStatus();
}

async function lazyReattachIfGraceDetached() {
  if (state.attachedTabId !== null || !state.detachedForGracePeriod) {
    return;
  }

  let targetTabId = null;
  if (typeof state.lastAttachedTabId === 'number') {
    try {
      const existingTab = await chrome.tabs.get(state.lastAttachedTabId);
      if (existingTab && typeof existingTab.id === 'number') {
        targetTabId = existingTab.id;
      }
    } catch {
      // Previous tab no longer exists; fall back to active tab.
    }
  }

  if (targetTabId === null) {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (activeTab && typeof activeTab.id === 'number') {
      targetTabId = activeTab.id;
    }
  }

  if (targetTabId !== null) {
    await attachToTab(targetTabId);
  }
}

async function cdpSend(method, params = {}) {
  if (state.attachedTabId === null) {
    throw createRpcError(ERROR_CODES.DEBUGGER_DETACHED, 'No Chrome tab is attached to the debugger');
  }
  try {
    return await chrome.debugger.sendCommand({ tabId: state.attachedTabId }, method, params);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes('Debugger is not attached') ||
      msg.includes('Detached while handling command') ||
      msg.includes('No target with given id') ||
      msg.includes('Cannot attach to this target')
    ) {
      throw createRpcError(ERROR_CODES.DEBUGGER_DETACHED, msg);
    }
    throw createRpcError(ERROR_CODES.CDP_ERROR, `CDP ${method} failed: ${msg}`);
  }
}

async function evaluateInPage(expression, returnByValue = true) {
  const evalResult = await cdpSend('Runtime.evaluate', {
    expression,
    returnByValue,
    awaitPromise: false,
  });
  if (evalResult && evalResult.exceptionDetails) {
    const description =
      evalResult.exceptionDetails.exception?.description ||
      evalResult.exceptionDetails.text ||
      'Runtime evaluation exception';
    throw createRpcError(ERROR_CODES.CDP_ERROR, description);
  }
  return evalResult?.result?.value;
}

async function resolveAndScrollElement({ selector, ai_id }) {
  const target = {
    selector: typeof selector === 'string' && selector.length > 0 ? selector : null,
    ai_id: typeof ai_id === 'string' && ai_id.length > 0 ? ai_id : null,
  };

  if (!target.selector && !target.ai_id) {
    throw createRpcError(ERROR_CODES.ELEMENT_NOT_FOUND, 'Either selector or ai_id must be provided');
  }

  const scrollExpr = `((target) => {
    let el = null;
    if (target.ai_id) {
      const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(target.ai_id)
        : target.ai_id.replace(/"/g, '\\\\"');
      el = document.querySelector('[data-ai-id="' + escaped + '"]');
    } else if (target.selector) {
      el = document.querySelector(target.selector);
    }
    if (!el) return null;
    el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
    return true;
  })(${JSON.stringify(target)})`;

  const found = await evaluateInPage(scrollExpr, true);
  if (!found) {
    throw createRpcError(
      ERROR_CODES.ELEMENT_NOT_FOUND,
      `Element not found for ${target.ai_id ? `ai_id="${target.ai_id}"` : `selector="${target.selector}"`}`
    );
  }

  await delay(50);

  const rectExpr = `((target) => {
    let el = null;
    if (target.ai_id) {
      const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(target.ai_id)
        : target.ai_id.replace(/"/g, '\\\\"');
      el = document.querySelector('[data-ai-id="' + escaped + '"]');
    } else if (target.selector) {
      el = document.querySelector(target.selector);
    }
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return {
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
      viewportWidth: window.innerWidth || document.documentElement.clientWidth || 1280,
      viewportHeight: window.innerHeight || document.documentElement.clientHeight || 800,
    };
  })(${JSON.stringify(target)})`;

  const rect = await evaluateInPage(rectExpr, true);
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    throw createRpcError(
      ERROR_CODES.ELEMENT_NOT_FOUND,
      `Element is not visible or has zero size for ${target.ai_id ? `ai_id="${target.ai_id}"` : `selector="${target.selector}"`}`
    );
  }

  const jitterX = Math.min(4, Math.floor(rect.width / 4));
  const jitterY = Math.min(4, Math.floor(rect.height / 4));
  const rawX = rect.x + rect.width / 2 + (jitterX > 0 ? randomInt(-jitterX, jitterX) : 0);
  const rawY = rect.y + rect.height / 2 + (jitterY > 0 ? randomInt(-jitterY, jitterY) : 0);

  const x = Math.max(1, Math.min(Math.round(rawX), Math.max(1, rect.viewportWidth - 1)));
  const y = Math.max(1, Math.min(Math.round(rawY), Math.max(1, rect.viewportHeight - 1)));

  return { x, y, rect };
}

async function dispatchMouseClick(x, y, button = 'left', clickCount = 1) {
  await cdpSend('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x,
    y,
    button: 'none',
    clickCount: 0,
  });
  await delay(randomInt(15, 40));

  for (let i = 1; i <= clickCount; i += 1) {
    await cdpSend('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button,
      clickCount: i,
    });
    await delay(randomInt(30, 90));
    await cdpSend('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button,
      clickCount: i,
    });
    if (i < clickCount) {
      await delay(randomInt(40, 80));
    }
  }
}

// --- 7 Atomic CDP Commands ---

async function cmdNavigate(params = {}) {
  const { url, waitUntil = 'domcontentloaded', timeoutMs = 30_000 } = params;
  if (typeof url !== 'string' || !url) {
    throw createRpcError(ERROR_CODES.CDP_ERROR, 'navigate requires a valid url');
  }
  if (state.attachedTabId === null) {
    throw createRpcError(ERROR_CODES.DEBUGGER_DETACHED, 'No Chrome tab is attached to the debugger');
  }

  const targetEvent = waitUntil === 'load' ? 'Page.loadEventFired' : 'Page.domContentEventFired';
  const tabId = state.attachedTabId;

  let cancelWait = () => {};
  const waitForPageEvent = new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      chrome.debugger.onEvent.removeListener(onEvent);
      clearTimeout(timer);
      state.activeAbortCallbacks.delete(onAbort);
    };

    cancelWait = () => {
      if (!settled) {
        settled = true;
        cleanup();
      }
    };

    const onEvent = (source, method) => {
      if (source.tabId === tabId && method === targetEvent && !settled) {
        settled = true;
        cleanup();
        resolve();
      }
    };

    const onAbort = (err) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    };

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(
          createRpcError(
            ERROR_CODES.TIMEOUT,
            `Navigation timed out after ${timeoutMs}ms waiting for ${targetEvent}`
          )
        );
      }
    }, timeoutMs);

    state.activeAbortCallbacks.add(onAbort);
    chrome.debugger.onEvent.addListener(onEvent);
  });

  let navResult;
  try {
    navResult = await cdpSend('Page.navigate', { url });
  } catch (err) {
    cancelWait();
    throw err;
  }

  if (navResult && navResult.errorText) {
    cancelWait();
    throw createRpcError(ERROR_CODES.CDP_ERROR, `Navigation failed: ${navResult.errorText}`);
  }

  if (navResult && navResult.loaderId) {
    await waitForPageEvent;
  } else {
    cancelWait();
    await delay(50);
  }

  let currentUrl = url;
  let currentTitle = '';
  try {
    const tab = await chrome.tabs.get(tabId);
    currentUrl = tab.url || url;
    currentTitle = tab.title || '';
    state.attachedTabUrl = currentUrl;
    state.attachedTabTitle = currentTitle;
    sendStatusFrame();
    broadcastStatusToPopup();
  } catch {
    // Fallback if tab query is briefly unavailable.
  }

  return {
    url: currentUrl,
    title: currentTitle,
    frameId: navResult?.frameId,
  };
}

async function cmdSnapshot(params = {}) {
  const expression = buildDomDistillerExpression(params);
  const snapshot = await evaluateInPage(expression, true);
  if (!snapshot || typeof snapshot !== 'object') {
    throw createRpcError(ERROR_CODES.CDP_ERROR, 'DOM distiller returned an empty snapshot');
  }
  state.attachedTabUrl = snapshot.url || state.attachedTabUrl;
  state.attachedTabTitle = snapshot.title || state.attachedTabTitle;
  return snapshot;
}

async function cmdScreenshot(params = {}) {
  const { format = 'png', quality, fullPage = false } = params;
  const cdpParams = { format };
  if ((format === 'jpeg' || format === 'webp') && typeof quality === 'number') {
    cdpParams.quality = quality;
  }
  if (fullPage) {
    cdpParams.captureBeyondViewport = true;
  }
  const result = await cdpSend('Page.captureScreenshot', cdpParams);
  return {
    format,
    data: result.data,
  };
}

async function cmdClick(params = {}) {
  const { selector, ai_id, button = 'left', clickCount = 1 } = params;
  const { x, y } = await resolveAndScrollElement({ selector, ai_id });
  await dispatchMouseClick(x, y, button, clickCount);
  return {
    clicked: true,
    x,
    y,
    button,
    clickCount,
  };
}

async function cmdPressKey(params = {}) {
  const { key, keyCode, code, modifiers = [] } = params;
  if (typeof key !== 'string' || key.length === 0) {
    throw createRpcError(ERROR_CODES.CDP_ERROR, 'press_key requires a non-empty key');
  }

  let modifierMask = 0;
  for (const mod of modifiers) {
    if (MODIFIER_BITS[mod]) {
      modifierMask |= MODIFIER_BITS[mod];
    }
  }

  const special = SPECIAL_KEYS[key];
  const resolvedKey = special?.key ?? key;
  let inferredCode = resolvedKey;
  if (resolvedKey.length === 1) {
    if (/^[0-9]$/.test(resolvedKey)) {
      inferredCode = `Digit${resolvedKey}`;
    } else if (/^[a-zA-Z]$/.test(resolvedKey)) {
      inferredCode = `Key${resolvedKey.toUpperCase()}`;
    }
  }
  const resolvedCode = code ?? special?.code ?? inferredCode;
  const resolvedKeyCode =
    keyCode ??
    special?.keyCode ??
    (resolvedKey.length === 1 ? resolvedKey.toUpperCase().charCodeAt(0) : 0);

  const hasControlModifier = Boolean(
    modifierMask & (MODIFIER_BITS.Control | MODIFIER_BITS.Meta | MODIFIER_BITS.Alt)
  );
  const resolvedText = !hasControlModifier
    ? (special?.text ?? (resolvedKey.length === 1 ? resolvedKey : undefined))
    : undefined;

  const keyDownPayload = {
    type: resolvedText ? 'keyDown' : 'rawKeyDown',
    key: resolvedKey,
    code: resolvedCode,
    windowsVirtualKeyCode: resolvedKeyCode,
    nativeVirtualKeyCode: resolvedKeyCode,
    modifiers: modifierMask,
  };
  if (resolvedText !== undefined) {
    keyDownPayload.text = resolvedText;
    keyDownPayload.unmodifiedText = resolvedText;
  }

  await cdpSend('Input.dispatchKeyEvent', keyDownPayload);
  await delay(randomInt(25, 60));
  await cdpSend('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: resolvedKey,
    code: resolvedCode,
    windowsVirtualKeyCode: resolvedKeyCode,
    nativeVirtualKeyCode: resolvedKeyCode,
    modifiers: modifierMask,
  });

  return {
    pressed: true,
    key: resolvedKey,
    code: resolvedCode,
    modifiers,
  };
}

async function cmdType(params = {}) {
  const { selector, ai_id, text = '', humanize = true, clearFirst = false } = params;
  const { x, y } = await resolveAndScrollElement({ selector, ai_id });

  await dispatchMouseClick(x, y, 'left', 1);
  await delay(randomInt(60, 120));

  if (clearFirst) {
    const isMac = /Mac|iPhone|iPad/i.test(
      (typeof navigator !== 'undefined' && (navigator.platform || navigator.userAgent)) || ''
    );
    const selectAllModifier = isMac ? MODIFIER_BITS.Meta : MODIFIER_BITS.Control;
    await cdpSend('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
      modifiers: selectAllModifier,
      commands: ['selectAll'],
    });
    await delay(randomInt(20, 45));
    await cdpSend('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
      modifiers: selectAllModifier,
    });
    await delay(randomInt(25, 60));
    await cmdPressKey({ key: 'Backspace' });
    await delay(randomInt(30, 70));
  }

  const chars = Array.from(String(text));
  if (humanize) {
    for (let i = 0; i < chars.length; i += 1) {
      if (state.attachedTabId === null) {
        throw createRpcError(ERROR_CODES.DEBUGGER_DETACHED, 'Debugger detached while typing');
      }
      await cdpSend('Input.insertText', { text: chars[i] });
      if (i < chars.length - 1) {
        await delay(randomInt(40, 140));
      }
    }
  } else if (chars.length > 0) {
    await cdpSend('Input.insertText', { text: String(text) });
  }

  return {
    typed: true,
    length: chars.length,
    humanize,
  };
}

async function cmdScroll(params = {}) {
  const {
    steps = 3,
    deltaY = 500,
    deltaX = 0,
    minDelayMs = 200,
    maxDelayMs = 700,
  } = params;

  const viewport = await evaluateInPage(
    `({ width: window.innerWidth || 1280, height: window.innerHeight || 800 })`,
    true
  );
  const centerX = Math.round((viewport?.width || 1280) / 2);
  const centerY = Math.round((viewport?.height || 800) / 2);

  const lowDelay = Math.min(minDelayMs, maxDelayMs);
  const highDelay = Math.max(minDelayMs, maxDelayMs);
  let totalDeltaY = 0;

  for (let i = 0; i < steps; i += 1) {
    if (state.attachedTabId === null) {
      throw createRpcError(ERROR_CODES.DEBUGGER_DETACHED, 'Debugger detached while scrolling');
    }
    const factorY = deltaY !== 0 ? 1 + (Math.random() * 0.24 - 0.12) : 1;
    const factorX = deltaX !== 0 ? 1 + (Math.random() * 0.24 - 0.12) : 1;
    const x = Math.max(10, centerX + randomInt(-40, 40));
    const y = Math.max(10, centerY + randomInt(-40, 40));
    const stepDeltaX = Math.round(deltaX * factorX);
    const stepDeltaY = Math.round(deltaY * factorY);
    totalDeltaY += stepDeltaY;

    await cdpSend('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX: stepDeltaX,
      deltaY: stepDeltaY,
    });

    if (i < steps - 1) {
      await delay(randomInt(lowDelay, highDelay));
    }
  }

  return {
    scrolled: true,
    steps,
    totalDeltaY,
  };
}

const COMMAND_HANDLERS = {
  navigate: cmdNavigate,
  snapshot: cmdSnapshot,
  screenshot: cmdScreenshot,
  click: cmdClick,
  type: cmdType,
  scroll: cmdScroll,
  press_key: cmdPressKey,
};

async function handleIncomingMessage(ws, rawData) {
  let msg;
  try {
    msg = JSON.parse(typeof rawData === 'string' ? rawData : String(rawData));
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'auth_ok') {
    if (state.ws !== ws) return;
    state.authenticated = true;
    state.connectionState = 'connected';
    state.deviceId = typeof msg.deviceId === 'string' ? msg.deviceId : state.deviceId;
    state.deviceName = typeof msg.name === 'string' ? msg.name : state.deviceName;
    state.deviceStatus = typeof msg.status === 'string' ? msg.status : state.deviceStatus;
    state.reconnectAttempts = 0;
    state.authHalted = false;
    state.lastError = null;
    state.disconnectedSince = null;
    clearDebuggerGraceTimer();

    await persistFields({
      deviceId: state.deviceId,
      deviceName: state.deviceName,
      authHalted: false,
      lastError: null,
    });

    startHeartbeat(ws);
    sendStatusFrame();
    broadcastStatusToPopup();
    return;
  }

  if (msg.type === 'pong') {
    state.lastPongAt = Date.now();
    broadcastStatusToPopup();
    return;
  }

  if (msg.type === 'ping') {
    sendWsJson({ type: 'pong', ts: typeof msg.ts === 'number' ? msg.ts : Date.now() });
    return;
  }

  if (typeof msg.id === 'string' && typeof msg.action === 'string') {
    const handler = COMMAND_HANDLERS[msg.action];
    if (!handler) {
      sendWsJson({
        id: msg.id,
        ok: false,
        error: {
          code: ERROR_CODES.CDP_ERROR,
          message: `Unsupported RPC action: ${msg.action}`,
        },
      });
      return;
    }

    try {
      await lazyReattachIfGraceDetached();
      const data = await handler(msg.params || {});
      sendWsJson({
        id: msg.id,
        ok: true,
        data,
      });
    } catch (err) {
      sendWsJson({
        id: msg.id,
        ok: false,
        error: toRpcErrorPayload(err),
      });
    }
  }
}

// --- Chrome Event Listeners ---

chrome.debugger.onDetach.addListener((source, reason) => {
  if (state.detachingForGrace) return;
  if (source.tabId !== state.attachedTabId) return;
  clearDebuggerGraceTimer();
  state.attachedTabId = null;
  state.attachedTabUrl = '';
  state.attachedTabTitle = '';
  state.detachedForGracePeriod = false;
  state.lastAttachedTabId = null;
  state.lastError = `Debugger detached: ${reason}`;
  void persistFields({
    detachedForGracePeriod: false,
    lastAttachedTabId: null,
  });
  abortActiveCommands(ERROR_CODES.DEBUGGER_DETACHED, `Debugger detached (${reason})`);
  sendStatusFrame();
  broadcastStatusToPopup();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === state.lastAttachedTabId) {
    state.lastAttachedTabId = null;
    state.detachedForGracePeriod = false;
    void persistFields({
      lastAttachedTabId: null,
      detachedForGracePeriod: false,
    });
  }
  if (tabId !== state.attachedTabId) return;
  clearDebuggerGraceTimer();
  state.attachedTabId = null;
  state.attachedTabUrl = '';
  state.attachedTabTitle = '';
  state.lastError = 'Attached tab was closed';
  abortActiveCommands(ERROR_CODES.DEBUGGER_DETACHED, 'Attached tab was closed');
  sendStatusFrame();
  broadcastStatusToPopup();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (tabId !== state.attachedTabId) return;
  let changed = false;
  if (typeof changeInfo.url === 'string' && changeInfo.url !== state.attachedTabUrl) {
    state.attachedTabUrl = changeInfo.url;
    changed = true;
  }
  if (typeof changeInfo.title === 'string' && changeInfo.title !== state.attachedTabTitle) {
    state.attachedTabTitle = changeInfo.title;
    changed = true;
  }
  if (!changed && tab) {
    if (tab.url && tab.url !== state.attachedTabUrl) {
      state.attachedTabUrl = tab.url;
      changed = true;
    }
    if (tab.title && tab.title !== state.attachedTabTitle) {
      state.attachedTabTitle = tab.title;
      changed = true;
    }
  }
  if (changed) {
    sendStatusFrame();
    broadcastStatusToPopup();
  }
});

if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (!alarm || alarm.name !== WATCHDOG_ALARM_NAME) return;
    void (async () => {
      await loadConfig();
      await checkDebuggerGracePeriod();
      if (
        state.config.autoConnect &&
        state.config.serverUrl &&
        state.config.pairingToken &&
        !state.manualDisconnect &&
        !state.authHalted &&
        (!state.ws || state.ws.readyState === WebSocket.CLOSED) &&
        state.connectionState === 'disconnected'
      ) {
        connectWebSocket();
      }
    })();
  });
}

// --- Popup RPC Bridge ---

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') {
    return false;
  }

  (async () => {
    try {
      switch (message.type) {
        case 'GET_STATUS': {
          await loadConfig();
          sendResponse({ ok: true, status: getPublicStatus() });
          break;
        }
        case 'CONNECT': {
          const { serverUrl, pairingToken, profileName } = message.payload || {};
          state.authHalted = false;
          state.lastError = null;
          state.manualDisconnect = false;
          state.reconnectAttempts = 0;
          await saveConfig({
            serverUrl: typeof serverUrl === 'string' ? serverUrl.trim() : state.config.serverUrl,
            pairingToken:
              typeof pairingToken === 'string' ? pairingToken.trim() : state.config.pairingToken,
            profileName: typeof profileName === 'string' ? profileName.trim() : '',
            autoConnect: true,
          });
          await persistFields({
            authHalted: false,
            lastError: null,
          });
          await ensureWatchdogAlarm();
          connectWebSocket();
          sendResponse({ ok: true, status: getPublicStatus() });
          break;
        }
        case 'DISCONNECT': {
          await saveConfig({ autoConnect: false });
          disconnectWebSocket();
          sendResponse({ ok: true, status: getPublicStatus() });
          break;
        }
        case 'ATTACH_ACTIVE_TAB': {
          const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!activeTab || typeof activeTab.id !== 'number') {
            throw new Error('No active tab found in current window');
          }
          const status = await attachToTab(activeTab.id);
          sendResponse({ ok: true, status });
          break;
        }
        case 'DETACH_TAB': {
          const status = await detachDebugger();
          sendResponse({ ok: true, status });
          break;
        }
        default: {
          sendResponse({ ok: false, error: `Unknown message type: ${String(message.type)}` });
        }
      }
    } catch (err) {
      state.lastError = err instanceof Error ? err.message : String(err);
      broadcastStatusToPopup();
      sendResponse({
        ok: false,
        error: state.lastError,
        status: getPublicStatus(),
      });
    }
  })();

  return true;
});

function initAutoConnect() {
  void ensureWatchdogAlarm();
  loadConfig().then((cfg) => {
    if (
      cfg.autoConnect &&
      cfg.serverUrl &&
      cfg.pairingToken &&
      !state.authHalted &&
      state.connectionState === 'disconnected'
    ) {
      connectWebSocket();
    }
  });
}

chrome.runtime.onStartup.addListener(() => {
  initAutoConnect();
});

chrome.runtime.onInstalled.addListener(() => {
  initAutoConnect();
});

initAutoConnect();

// Exported hooks for automated unit testing (unused by Chrome MV3 service worker runtime).
export {
  DEBUGGER_GRACE_PERIOD_MS,
  WATCHDOG_ALARM_NAME,
  buildWebSocketUrl,
  checkDebuggerGracePeriod,
  detachForGracePeriod,
  getPublicStatus,
  state as __testState,
};
