const els = {
  connBadge: document.getElementById('connBadge'),
  connLabel: document.getElementById('connLabel'),
  serverUrl: document.getElementById('serverUrl'),
  profileName: document.getElementById('profileName'),
  pairingToken: document.getElementById('pairingToken'),
  toggleTokenBtn: document.getElementById('toggleTokenBtn'),
  connectBtn: document.getElementById('connectBtn'),
  disconnectBtn: document.getElementById('disconnectBtn'),
  attachBtn: document.getElementById('attachBtn'),
  detachBtn: document.getElementById('detachBtn'),
  deviceValue: document.getElementById('deviceValue'),
  attachedTabValue: document.getElementById('attachedTabValue'),
  heartbeatValue: document.getElementById('heartbeatValue'),
  errorBox: document.getElementById('errorBox'),
};

let initializedInputs = false;
let latestStatus = null;

function formatHeartbeat(ts) {
  if (!ts) return '—';
  const secondsAgo = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  const timeStr = new Date(ts).toLocaleTimeString();
  return `${timeStr} (${secondsAgo}s ago)`;
}

function renderStatus(status) {
  if (!status) return;
  latestStatus = status;

  if (!initializedInputs && status.config) {
    els.serverUrl.value = status.config.serverUrl || '';
    els.profileName.value = status.config.profileName || '';
    els.pairingToken.value = status.config.pairingToken || '';
    initializedInputs = true;
  }

  const state = status.connectionState || 'disconnected';
  if (status.authHalted) {
    els.connBadge.className = 'badge halted';
    els.connLabel.textContent = 'Halted (Auth)';
  } else if (state === 'connected') {
    els.connBadge.className = 'badge connected';
    els.connLabel.textContent = 'Connected';
  } else if (state === 'connecting') {
    els.connBadge.className = 'badge connecting';
    els.connLabel.textContent = 'Connecting...';
  } else {
    els.connBadge.className = 'badge disconnected';
    els.connLabel.textContent = 'Disconnected';
  }

  els.connectBtn.disabled = state === 'connected' || state === 'connecting';
  els.disconnectBtn.disabled = state === 'disconnected' && !status.authHalted;
  els.detachBtn.disabled = !status.debuggerAttached && !status.detachedForGracePeriod;

  if (status.deviceId) {
    els.deviceValue.textContent = status.deviceName
      ? `${status.deviceName} (${status.deviceId})`
      : status.deviceId;
  } else {
    els.deviceValue.textContent = 'Not authenticated';
  }

  if (status.debuggerAttached && status.attachedTabId !== null) {
    const label = status.attachedTabTitle || status.attachedTabUrl || 'Attached';
    els.attachedTabValue.textContent = `#${status.attachedTabId} — ${label}`;
  } else if (status.detachedForGracePeriod) {
    const tabHint =
      typeof status.lastAttachedTabId === 'number' ? ` (tab #${status.lastAttachedTabId})` : '';
    els.attachedTabValue.textContent = `Auto re-attach ready${tabHint}`;
  } else {
    els.attachedTabValue.textContent = 'None';
  }

  els.heartbeatValue.textContent = formatHeartbeat(status.lastPongAt);

  if (status.lastError) {
    els.errorBox.textContent = status.lastError;
    els.errorBox.classList.add('visible');
  } else {
    els.errorBox.textContent = '';
    els.errorBox.classList.remove('visible');
  }
}

async function sendRuntimeMessage(type, payload) {
  const response = await chrome.runtime.sendMessage({ type, payload });
  if (response?.status) {
    renderStatus(response.status);
  }
  if (response && !response.ok && response.error) {
    els.errorBox.textContent = response.error;
    els.errorBox.classList.add('visible');
  }
  return response;
}

els.toggleTokenBtn.addEventListener('click', () => {
  const hidden = els.pairingToken.type === 'password';
  els.pairingToken.type = hidden ? 'text' : 'password';
  els.toggleTokenBtn.textContent = hidden ? 'Hide' : 'Show';
});

els.connectBtn.addEventListener('click', async () => {
  await sendRuntimeMessage('CONNECT', {
    serverUrl: els.serverUrl.value.trim(),
    pairingToken: els.pairingToken.value.trim(),
    profileName: els.profileName.value.trim(),
  });
});

els.disconnectBtn.addEventListener('click', async () => {
  await sendRuntimeMessage('DISCONNECT');
});

els.attachBtn.addEventListener('click', async () => {
  await sendRuntimeMessage('ATTACH_ACTIVE_TAB');
});

els.detachBtn.addEventListener('click', async () => {
  await sendRuntimeMessage('DETACH_TAB');
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'STATUS_UPDATE' && message.status) {
    renderStatus(message.status);
  }
});

// Keep relative heartbeat timestamp fresh while popup is open.
setInterval(() => {
  if (latestStatus?.lastPongAt) {
    els.heartbeatValue.textContent = formatHeartbeat(latestStatus.lastPongAt);
  }
}, 1000);

sendRuntimeMessage('GET_STATUS');
