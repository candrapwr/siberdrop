/**
 * app.js — orchestration: signaling ↔ peer connections ↔ transfer ↔ UI
 * ------------------------------------------------------------------
 * This module wires everything together:
 *   • WebSocket signaling client (connect to the Node server)
 *   • PeerManager (one RTCPeerConnection per remote device)
 *   • File/text transfer (chunked, with auto-zip & preview)
 *   • DOM rendering & events
 * ------------------------------------------------------------------
 */

import { PeerManager } from './peer-connection.js';
import {
  sendFiles,
  receiveFiles,
  zipFiles,
  downloadBlob,
  fileIcon,
  isPreviewable,
  formatBytes,
} from './file-transfer.js';

// ---------------------------------------------------------------------------
// Identity (persisted across reloads)
// ---------------------------------------------------------------------------

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

const store = {
  get uuid() { return localStorage.getItem('siberdrop:uuid'); },
  set uuid(v) { localStorage.setItem('siberdrop:uuid', v); },
  get name() { return localStorage.getItem('siberdrop:name'); },
  set name(v) { localStorage.setItem('siberdrop:name', v); },
};

const MY_UUID = store.uuid || (uuid());
store.uuid = MY_UUID;
const MY_NAME = store.name || guessDefaultName();
store.name = MY_NAME;

function guessDefaultName() {
  const ua = navigator.userAgent;
  let os = 'Perangkat';
  if (/iPhone|iPad|iPod/.test(ua)) os = 'iOS';
  else if (/Mac/.test(ua)) os = 'Mac';
  else if (/Android/.test(ua)) os = 'Android';
  else if (/Windows/.test(ua)) os = 'Windows';
  else if (/Linux/.test(ua)) os = 'Linux';
  return os;
}

// ---------------------------------------------------------------------------
// DOM references
// ---------------------------------------------------------------------------

const $ = (sel) => document.querySelector(sel);
const els = {
  connStatus: $('#conn-status'),
  connLabel: $('#conn-status .label'),
  meAvatar: $('#me-avatar'),
  meName: $('#me-name'),
  peers: $('#peers'),
  emptyState: $('#empty-state'),
  fileInput: $('#file-input'),
  toast: $('#toast'),
  // accept dialog
  acceptDialog: $('#accept-dialog'),
  acceptTitle: $('#accept-title'),
  acceptDetail: $('#accept-detail'),
  acceptFiles: $('#accept-files'),
  acceptYes: $('#accept-yes'),
  acceptNo: $('#accept-no'),
  // receive dialog
  receiveDialog: $('#receive-dialog'),
  receiveHeader: $('#receive-header h3'),
  receiveClose: $('#receive-close'),
  progressBar: $('#progress-bar'),
  progressText: $('#progress-text'),
  progressSize: $('#progress-size'),
  previewArea: $('#preview-area'),
  receiveDownload: $('#receive-download'),
  // text dialog
  textDialog: $('#text-dialog'),
  textInput: $('#text-input'),
  textSend: $('#text-send'),
  textCancel: $('#text-cancel'),
  // text toast
  // drop overlay
  dropOverlay: $('#drop-overlay'),
  dropTargetName: $('#drop-target-name'),
};

// ---------------------------------------------------------------------------
// Signaling client
// ---------------------------------------------------------------------------

let ws = null;
let peers = new Map(); // uuid -> { uuid, name } (remote peers known via 'peers' message)
let pendingTransferHandler = null; // active receiver message handler

const signaler = {
  sendSignal(to, data) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'signal', to, data }));
    }
  },
};

const peerManager = new PeerManager({
  signaler,
  onMessage: handlePeerMessage,
  onPeerOpen: () => {},
  onPeerClose: (uuid) => {},
});

function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}`);

  ws.onopen = () => {
    setConnStatus(true);
    ws.send(JSON.stringify({ type: 'join', uuid: MY_UUID, name: MY_NAME }));
  };

  ws.onmessage = (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    switch (msg.type) {
      case 'peers':
        updatePeerList(msg.peers);
        break;
      case 'signal':
        peerManager.routeSignal(msg.from, msg.data);
        break;
      default:
        break;
    }
  };

  ws.onclose = () => {
    setConnStatus(false);
    // Reconnect after a short delay.
    setTimeout(connect, 1500);
  };

  ws.onerror = () => {
    try { ws.close(); } catch {}
  };
}

// ---------------------------------------------------------------------------
// Peer list rendering
// ---------------------------------------------------------------------------

function setConnStatus(online) {
  els.connStatus.classList.toggle('online', online);
  els.connLabel.textContent = online ? 'Terhubung' : 'Menghubungkan…';
}

const AVATAR_GRADIENTS = [
  ['#4361ee', '#3a0ca3'],
  ['#4cc9f0', '#4361ee'],
  ['#f72585', '#7209b7'],
  ['#2dd4bf', '#0891b2'],
  ['#f59e0b', '#dc2626'],
  ['#8b5cf6', '#6366f1'],
];

function avatarStyle(uuid) {
  let hash = 0;
  for (let i = 0; i < uuid.length; i++) hash = (hash * 31 + uuid.charCodeAt(i)) >>> 0;
  const [a, b] = AVATAR_GRADIENTS[hash % AVATAR_GRADIENTS.length];
  return `linear-gradient(135deg, ${a}, ${b})`;
}

function avatarInitial(name) {
  return (name || '?').trim().charAt(0).toUpperCase() || '?';
}

function updatePeerList(list) {
  const incoming = new Map(list.filter((p) => p.uuid !== MY_UUID).map((p) => [p.uuid, p]));
  peers = incoming;

  els.peers.innerHTML = '';
  for (const peer of incoming.values()) {
    els.peers.appendChild(renderPeer(peer));
  }
  els.emptyState.style.display = incoming.size === 0 ? 'block' : 'none';
}

function renderPeer(peer) {
  const card = document.createElement('div');
  card.className = 'peer';
  card.dataset.uuid = peer.uuid;

  // Avatar wrapped so radar rings + sweep can animate around it.
  const avatarWrap = document.createElement('div');
  avatarWrap.className = 'peer-avatar-wrap';
  const ring1 = document.createElement('div');
  ring1.className = 'radar-ring';
  const ring2 = document.createElement('div');
  ring2.className = 'radar-ring';
  const ring3 = document.createElement('div');
  ring3.className = 'radar-ring';
  const sweep = document.createElement('div');
  sweep.className = 'radar-sweep';
  const avatar = document.createElement('div');
  avatar.className = 'peer-avatar';
  avatar.textContent = avatarInitial(peer.name);
  avatar.style.background = avatarStyle(peer.uuid);
  avatarWrap.append(ring1, ring2, ring3, sweep, avatar);

  const name = document.createElement('div');
  name.className = 'peer-name';
  name.textContent = peer.name;

  const actions = document.createElement('div');
  actions.className = 'peer-actions';

  const sendBtn = document.createElement('button');
  sendBtn.className = 'peer-btn';
  sendBtn.title = 'Kirim file';
  sendBtn.textContent = '📤';
  sendBtn.onclick = (e) => { e.stopPropagation(); openFilePicker(peer.uuid); };

  const textBtn = document.createElement('button');
  textBtn.className = 'peer-btn';
  textBtn.title = 'Kirim pesan';
  textBtn.textContent = '💬';
  textBtn.onclick = (e) => { e.stopPropagation(); openTextDialog(peer.uuid); };

  actions.append(sendBtn, textBtn);

  card.append(avatarWrap, name, actions);

  // Click the card itself also opens the file picker.
  card.onclick = () => openFilePicker(peer.uuid);

  // Drag & drop files onto this card.
  setupDropZone(card, peer);

  return card;
}

// ---------------------------------------------------------------------------
// Send flow
// ---------------------------------------------------------------------------

let activePeerUuid = null; // target for the hidden file input / text dialog

function openFilePicker(uuid) {
  activePeerUuid = uuid;
  els.fileInput.value = '';
  els.fileInput.click();
}

els.fileInput.addEventListener('change', async () => {
  const files = [...els.fileInput.files];
  if (files.length && activePeerUuid) {
    await doSend(activePeerUuid, files);
  }
});

async function doSend(uuid, files) {
  if (!files.length) return;
  let peer;
  try {
    peer = await peerManager.connect(uuid);
  } catch (err) {
    showToast('Gagal terhubung ke perangkat: ' + err.message);
    return;
  }

  // Sender-side progress UI (reuses the receive dialog styling).
  openReceiveDialog(`Mengirim ke ${peerName(uuid)}…`);
  els.receiveDownload.disabled = true;
  els.receiveDownload.textContent = 'Mengirim…';
  setProgress(0, files.reduce((s, f) => s + f.size, 0));

  await sendFiles(peer, files, {
    onWaitAccept: () => { els.progressText.textContent = 'Menunggu persetujuan…'; },
    onAccepted: () => { els.progressText.textContent = 'Mengirim…'; },
    onRejected: () => {
      showToast('Transfer ditolak oleh penerima.');
      closeReceiveDialog();
    },
    onProgress: (sent, total) => setProgress(sent, total),
    onError: (err) => {
      showToast('Gagal mengirim: ' + err.message);
      closeReceiveDialog();
    },
  });

  // On success, signal completion.
  if (peer.isOpen()) {
    setProgress(1, 1); // 100%
    els.progressText.textContent = 'Selesai ✓';
    els.receiveDownload.textContent = 'Tutup';
    els.receiveDownload.disabled = false;
    els.receiveDownload.onclick = closeReceiveDialog;
  }
}

function peerName(uuid) {
  return peers.get(uuid)?.name || 'perangkat';
}

// ---------------------------------------------------------------------------
// Text message flow
// ---------------------------------------------------------------------------

function openTextDialog(uuid) {
  activePeerUuid = uuid;
  els.textInput.value = '';
  els.textDialog.hidden = false;
  setTimeout(() => els.textInput.focus(), 50);
}

els.textCancel.addEventListener('click', () => { els.textDialog.hidden = true; });
els.textSend.addEventListener('click', sendText);
els.textInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendText(); }
});

async function sendText() {
  const text = els.textInput.value.trim();
  if (!text || !activePeerUuid) return;
  els.textDialog.hidden = true;
  try {
    const peer = await peerManager.connect(activePeerUuid);
    peer.send(JSON.stringify({ kind: 'text', text }));
    showToast('Pesan terkirim ✓');
  } catch (err) {
    showToast('Gagal mengirim pesan: ' + err.message);
  }
}

// ---------------------------------------------------------------------------
// Receive flow (incoming DataChannel messages)
// ---------------------------------------------------------------------------

function handlePeerMessage(uuid, data) {
  // If we have an active receiver handler, feed binary & control there.
  if (pendingTransferHandler) {
    pendingTransferHandler(data);
    // Non-binary messages may also be text/other; fall through for text.
  }

  if (typeof data !== 'string') return;

  let msg;
  try { msg = JSON.parse(data); } catch { return; }

  switch (msg.kind) {
    case 'transfer-request':
      onTransferRequest(uuid, msg);
      break;
    case 'transfer-complete':
      // Handled inside the receive handler's onComplete; nothing extra here.
      break;
    case 'text':
      showIncomingText(uuid, msg.text);
      break;
    default:
      break;
  }
}

function onTransferRequest(uuid, msg) {
  // Show the accept dialog.
  els.acceptTitle.textContent = `Transfer dari ${peerName(uuid)}`;
  els.acceptDetail.textContent =
    msg.files.length === 1
      ? `${msg.files[0].name} • ${formatBytes(msg.files[0].size)}`
      : `${msg.files.length} file • total ${formatBytes(msg.totalSize)}`;
  els.acceptFiles.innerHTML = msg.files
    .map((f) => `<div class="file-row"><span>${fileIcon(f.mime)} ${escapeHtml(f.name)}</span><span>${formatBytes(f.size)}</span></div>`)
    .join('');
  els.acceptDialog.hidden = false;

  const cleanup = () => {
    els.acceptDialog.hidden = true;
    els.acceptYes.onclick = null;
    els.acceptNo.onclick = null;
  };

  els.acceptYes.onclick = async () => {
    cleanup();
    // Open the receive dialog and set up the receiver.
    openReceiveDialog(`Menerima dari ${peerName(uuid)}…`);
    const peer = peerManager.peers.get(uuid);
    if (!peer) return;

    const handler = receiveFiles(peer, msg, {
      onProgress: (received, total) => setProgress(received, total),
      onComplete: (files) => onReceiveComplete(files),
      onError: (err) => {
        showToast('Gagal menerima: ' + err.message);
        closeReceiveDialog();
      },
    });
    pendingTransferHandler = handler;

    // Tell the sender we accept.
    peer.send(JSON.stringify({ kind: 'transfer-response', transferId: msg.transferId, accepted: true }));
  };

  els.acceptNo.onclick = () => {
    cleanup();
    const peer = peerManager.peers.get(uuid);
    if (peer) peer.send(JSON.stringify({ kind: 'transfer-response', transferId: msg.transferId, accepted: false }));
  };
}

let collectedFiles = []; // for the download button after completion

async function onReceiveComplete(files) {
  pendingTransferHandler = null;
  collectedFiles = files;

  // Build previews for media.
  els.previewArea.innerHTML = '';
  for (const f of files.slice(0, 12)) {
    const wrap = document.createElement('div');
    wrap.className = 'preview-item';
    if (isPreviewable(f.mime)) {
      const url = URL.createObjectURL(f.blob);
      if (f.mime.startsWith('image/')) {
        const img = document.createElement('img');
        img.src = url;
        wrap.appendChild(img);
      } else if (f.mime.startsWith('video/')) {
        const vid = document.createElement('video');
        vid.src = url;
        vid.controls = true;
        wrap.appendChild(vid);
      } else if (f.mime.startsWith('audio/')) {
        const aud = document.createElement('audio');
        aud.src = url;
        aud.controls = true;
        wrap.appendChild(aud);
      }
    } else {
      const thumb = document.createElement('div');
      thumb.className = 'preview-thumb';
      thumb.textContent = fileIcon(f.mime);
      wrap.appendChild(thumb);
    }
    const lbl = document.createElement('div');
    lbl.className = 'preview-name';
    lbl.textContent = f.name;
    wrap.appendChild(lbl);
    els.previewArea.appendChild(wrap);
  }

  // Auto-download (zip if >1 file, else single file).
  try {
    if (files.length === 1) {
      downloadBlob(files[0].blob, files[0].name);
    } else {
      const zipBlob = await zipFiles(files);
      downloadBlob(zipBlob, `siberdrop-${Date.now()}.zip`);
    }
  } catch (err) {
    console.error('[receive] auto-download failed', err);
  }

  els.progressText.textContent = 'Selesai ✓';
  els.receiveDownload.disabled = false;
  els.receiveDownload.textContent = 'Download lagi';
  els.receiveDownload.onclick = async () => {
    if (collectedFiles.length === 1) {
      downloadBlob(collectedFiles[0].blob, collectedFiles[0].name);
    } else {
      const zipBlob = await zipFiles(collectedFiles);
      downloadBlob(zipBlob, `siberdrop-${Date.now()}.zip`);
    }
  };
}

// ---------------------------------------------------------------------------
// Receive dialog helpers
// ---------------------------------------------------------------------------

function openReceiveDialog(title) {
  els.receiveHeader.textContent = title;
  els.progressBar.style.width = '0%';
  els.progressText.textContent = '0%';
  els.progressSize.textContent = '';
  els.previewArea.innerHTML = '';
  els.receiveDownload.disabled = true;
  els.receiveDownload.textContent = 'Download';
  els.receiveDownload.onclick = null;
  els.receiveDialog.hidden = false;
  requestWakeLock(); // keep screen on during transfer (best effort)
}

function closeReceiveDialog() {
  els.receiveDialog.hidden = true;
  pendingTransferHandler = null;
  collectedFiles = [];
  releaseWakeLock();
}

function setProgress(received, total) {
  const pct = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;
  els.progressBar.style.width = pct + '%';
  els.progressText.textContent = pct + '%';
  els.progressSize.textContent = `${formatBytes(received)} / ${formatBytes(total)}`;
}

els.receiveClose.addEventListener('click', closeReceiveDialog);

// ---------------------------------------------------------------------------
// Drag & drop onto a peer card
// ---------------------------------------------------------------------------

function setupDropZone(card, peer) {
  card.addEventListener('dragover', (e) => {
    e.preventDefault();
    card.classList.add('dragover');
  });
  card.addEventListener('dragleave', () => card.classList.remove('dragover'));
  card.addEventListener('drop', async (e) => {
    e.preventDefault();
    card.classList.remove('dragover');
    const files = [...(e.dataTransfer?.files || [])];
    if (files.length) await doSend(peer.uuid, files);
  });
}

// Global drag overlay (drop anywhere when there's a single peer).
let dragCounter = 0;
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer?.types?.includes('Files')) return;
  dragCounter++;
  if (peers.size === 1) {
    const only = [...peers.values()][0];
    els.dropTargetName.textContent = only.name;
    els.dropOverlay.hidden = false;
  }
});
window.addEventListener('dragleave', () => {
  dragCounter = Math.max(0, dragCounter - 1);
  if (dragCounter === 0) els.dropOverlay.hidden = true;
});
window.addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
window.addEventListener('drop', async (e) => {
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  dragCounter = 0;
  els.dropOverlay.hidden = true;
  // If dropped on a specific peer card, that card's own handler took it.
  if (e.target.closest('.peer')) return;
  if (peers.size === 1) {
    await doSend([...peers.values()][0].uuid, [...e.dataTransfer.files]);
  } else {
    showToast('Pilih perangkat tujuan dulu.');
  }
});

// ---------------------------------------------------------------------------
// Incoming text — bubble attached to sender's card + radar animation
// ---------------------------------------------------------------------------

function showIncomingText(uuid, text) {
  const card = els.peers.querySelector(`.peer[data-uuid="${cssEscape(uuid)}"]`);
  if (!card) {
    // Sender not in the grid anymore — fall back to a simple toast.
    showToast(`Pesan dari ${peerName(uuid)}: ${text}`);
    return;
  }

  // Trigger radar ping animation on the sender's avatar.
  card.classList.add('pinging');

  // Find or create the bubble for this card.
  let bubble = card.querySelector('.text-bubble');
  if (!bubble) {
    bubble = document.createElement('div');
    bubble.className = 'text-bubble';
    const body = document.createElement('div');
    body.className = 'text-bubble-body';
    const close = document.createElement('button');
    close.className = 'text-bubble-close';
    close.textContent = '✕';
    close.onclick = (e) => { e.stopPropagation(); hideBubble(card); };
    bubble.append(body, close);
    card.appendChild(bubble);
  }
  bubble.querySelector('.text-bubble-body').textContent = text;
  // Force reflow then show so the transition runs.
  requestAnimationFrame(() => bubble.classList.add('show'));

  // Auto-hide after a while, but keep radar pulsing a bit.
  clearTimeout(card._bubbleTimer);
  card._bubbleTimer = setTimeout(() => hideBubble(card), 12000);
}

function hideBubble(card) {
  const bubble = card.querySelector('.text-bubble');
  if (bubble) bubble.classList.remove('show');
  // Let the last radar ring finish, then stop pinging.
  setTimeout(() => card.classList.remove('pinging'), 1700);
}

function cssEscape(s) {
  return (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/"/g, '\\"');
}

// ---------------------------------------------------------------------------
// Misc UI helpers
// ---------------------------------------------------------------------------

function showToast(message) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => { els.toast.hidden = true; }, 3000);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// ---------------------------------------------------------------------------
// Local identity UI
// ---------------------------------------------------------------------------

function initMe() {
  els.meName.value = MY_NAME;
  els.meAvatar.textContent = avatarInitial(MY_NAME);
  els.meAvatar.style.background = avatarStyle(MY_UUID);

  els.meName.addEventListener('change', () => {
    const newName = els.meName.value.trim() || 'Perangkat';
    store.name = newName;
    els.meName.value = newName;
    els.meAvatar.textContent = avatarInitial(newName);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'rename', name: newName }));
    }
  });
  els.meName.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') els.meName.blur();
  });
}

// ---------------------------------------------------------------------------
// Wake lock (keep screen on during transfers) — best effort
// ---------------------------------------------------------------------------

let wakeLock = null;
async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
  } catch {}
}
function releaseWakeLock() {
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && pendingTransferHandler) requestWakeLock();
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

initMe();
connect();

// Expose internals for debugging in the browser console (no build step).
if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
  window.__siberdrop = { peerManager, ws: () => ws, peers: () => peers };
}
