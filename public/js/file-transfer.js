/**
 * file-transfer.js
 * ------------------------------------------------------------------
 * Send & receive files over an open DataChannel.
 *
 * Wire protocol (mix of JSON control messages + binary chunks):
 *
 *   sender -> receiver
 *     { kind:'transfer-request', transferId, files:[{name,size,mime}], totalSize }
 *     { kind:'file-header',   transferId, name, size, mime }
 *     <ArrayBuffer: 64KB chunk>  (repeated)
 *     { kind:'file-done',     transferId }
 *     { kind:'transfer-complete', transferId }
 *
 *   receiver -> sender
 *     { kind:'transfer-response', transferId, accepted:boolean }
 *     { kind:'transfer-progress', transferId, received:number }   (throttled)
 *
 * Text messages use a dedicated control message:
 *     { kind:'text', text:string }
 * ------------------------------------------------------------------
 */

// zip.js is loaded as a classic <script> in index.html and exposed as
// the global `zip`. We reference it lazily so the module can load even
// before the script tag finishes executing.

const CHUNK_SIZE = 64 * 1024; // 64 KB
const PROGRESS_INTERVAL_MS = 250; // throttle outgoing progress reports

const MEDIA = {
  image: /^image\//,
  video: /^video\//,
  audio: /^audio\//,
};

/** Is this MIME type something we can preview inline? */
export function isPreviewable(mime) {
  return MEDIA.image.test(mime) || MEDIA.video.test(mime) || MEDIA.audio.test(mime);
}

/** Human-readable byte size. */
export function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/** Generate a unique-ish transfer id without external deps. */
function makeId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/**
 * Send a File[] to a remote peer over its open DataChannel.
 *
 * @param {Peer} peer     An open Peer from peer-connection.js
 * @param {File[]} files  The files to send.
 * @param {object} hooks  { onProgress(received,total), onWaitAccept(), onAccepted(), onRejected(), onError(err) }
 */
export async function sendFiles(peer, files, hooks = {}) {
  const transferId = makeId();
  const meta = files.map((f) => ({ name: f.name, size: f.size, mime: f.type || 'application/octet-stream' }));
  const totalSize = meta.reduce((s, f) => s + f.size, 0);

  // 1) Ask the receiver whether to proceed.
  peer.send(JSON.stringify({ kind: 'transfer-request', transferId, files: meta, totalSize }));

  // Wait for the receiver's response.
  const accepted = await new Promise((resolve) => {
    const prev = peer.onMessage;
    let settled = false;
    peer.onMessage = (data) => {
      if (typeof data === 'string') {
        let msg;
        try { msg = JSON.parse(data); } catch { msg = null; }
        if (msg && msg.kind === 'transfer-response' && msg.transferId === transferId) {
          settled = true;
          peer.onMessage = prev; // restore
          resolve(!!msg.accepted);
          return;
        }
      }
      // Forward other messages to the previous handler while waiting.
      if (typeof prev === 'function') prev(data);
    };
    // Safety: if no response in 60s, abort.
    setTimeout(() => {
      if (!settled) {
        peer.onMessage = prev;
        resolve(false);
      }
    }, 60000);
  });

  if (!accepted) {
    if (typeof hooks.onRejected === 'function') hooks.onRejected();
    return;
  }
  if (typeof hooks.onAccepted === 'function') hooks.onAccepted();

  let sent = 0;
  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const fileMeta = meta[i];
      peer.send(JSON.stringify({ kind: 'file-header', transferId, name: fileMeta.name, size: fileMeta.size, mime: fileMeta.mime }));

      // Stream the file in chunks with backpressure.
      const stream = file.stream();
      const reader = stream.getReader();
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        let offset = 0;
        // value is a Uint8Array; split into CHUNK_SIZE pieces.
        while (offset < value.byteLength) {
          const slice = value.subarray(offset, offset + CHUNK_SIZE);
          await peer.waitForDrain();
          peer.send(slice);
          offset += slice.byteLength;
          sent += slice.byteLength;
        }
        if (typeof hooks.onProgress === 'function') hooks.onProgress(sent, totalSize);
      }
      peer.send(JSON.stringify({ kind: 'file-done', transferId }));
    }
    peer.send(JSON.stringify({ kind: 'transfer-complete', transferId }));
  } catch (err) {
    console.error('[transfer] send error', err);
    if (typeof hooks.onError === 'function') hooks.onError(err);
  }
}

/**
 * Receive an incoming transfer. Designed to be driven by app.js, which
 * routes DataChannel messages here once a transfer-request arrives.
 *
 * @param {Peer} peer
 * @param {object} request     The parsed transfer-request message.
 * @param {object} hooks       { onProgress, onComplete(files:Blob[]), onError }
 * @returns {function} A message handler `(data) => void` to feed in
 *                     subsequent DataChannel messages until completion.
 */
export function receiveFiles(peer, request, hooks = {}) {
  const { transferId, files: meta, totalSize } = request;
  let received = 0;
  let lastReport = 0;

  const collected = []; // {name, size, mime, blob}
  let current = null;   // { name, size, mime, chunks:Uint8Array[], got }
  let currentGot = 0;

  const handler = (data) => {
    if (data instanceof ArrayBuffer) {
      // Binary chunk for the current file.
      if (!current) return;
      current.chunks.push(new Uint8Array(data));
      currentGot += data.byteLength;
      received += data.byteLength;

      const now = performance.now();
      if (now - lastReport > PROGRESS_INTERVAL_MS) {
        lastReport = now;
        peer.send(JSON.stringify({ kind: 'transfer-progress', transferId, received }));
        if (typeof hooks.onProgress === 'function') hooks.onProgress(received, totalSize);
      }
      return;
    }

    // String control message.
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (msg.transferId && msg.transferId !== transferId) return;

    switch (msg.kind) {
      case 'file-header': {
        current = { name: msg.name, size: msg.size, mime: msg.mime, chunks: [] };
        currentGot = 0;
        break;
      }
      case 'file-done': {
        if (!current) break;
        const blob = new Blob(current.chunks, { type: current.mime });
        collected.push({ name: current.name, size: current.size, mime: current.mime, blob });
        current = null;
        break;
      }
      case 'transfer-complete': {
        // Final progress update.
        if (typeof hooks.onProgress === 'function') hooks.onProgress(received, totalSize);
        if (typeof hooks.onComplete === 'function') hooks.onComplete(collected);
        break;
      }
      default:
        break;
    }
  };

  return handler;
}

/**
 * Build a downloadable zip Blob from received file objects.
 * Uses zip.js (vendor bundle) which exposes a global `zip` with
 * `BlobWriter`, `ZipWriter` and `BlobReader`.
 */
export async function zipFiles(files) {
  const z = window.zip; // global from vendor/zip-full.min.js
  const zipWriter = new z.ZipWriter(new z.BlobWriter('application/zip'));
  for (const f of files) {
    await zipWriter.add(f.name, new z.BlobReader(f.blob));
  }
  return zipWriter.close();
}

/**
 * Trigger a browser download for a blob with the given filename.
 */
export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** Pick a friendly icon glyph for a file by mime type. */
export function fileIcon(mime) {
  if (MEDIA.image.test(mime)) return '🖼️';
  if (MEDIA.video.test(mime)) return '🎬';
  if (MEDIA.audio.test(mime)) return '🎵';
  if (/pdf/.test(mime)) return '📄';
  if (/zip|rar|7z|tar/.test(mime)) return '🗜️';
  if (/word|document/.test(mime)) return '📝';
  if (/sheet|excel|csv/.test(mime)) return '📊';
  return '📦';
}
