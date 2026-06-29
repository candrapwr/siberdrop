'use strict';

/**
 * siberdrop signaling server
 * ------------------------------------------------------------------
 * Two jobs only:
 *   1. Serve the static frontend from ./public
 *   2. Relay WebSocket signaling messages between browsers so they can
 *      establish a direct WebRTC peer connection.
 *
 * Files are NEVER routed through this server — they flow peer-to-peer
 * over the WebRTC DataChannel. Because we only target the local
 * network, the clients use `iceServers: []` (host candidates only),
 * so no STUN/TURN is required.
 * ------------------------------------------------------------------
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
require('dotenv').config({ quiet: true });
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------------------------------------------------------------------------
// Static file server
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

function serveStatic(req, res) {
  let urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';

  // Prevent path traversal.
  const filePath = path.join(PUBLIC_DIR, urlPath);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();

    // Cache-busting: rewrite local asset references in index.html to
    // append ?v=<mtime> so browsers always fetch the latest copy after
    // an edit (no manual version bump needed).
    if (ext === '.html') {
      data = injectAssetVersions(data);
    }

    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

/**
 * For every local <link href> / <script src> in the HTML, append a
 * version query derived from the asset's modification time. This busts
 * the browser cache automatically whenever the file changes on disk.
 *
 * Only local assets are touched (no scheme/host), so external URLs
 * like CDNs are left alone.
 */
function injectAssetVersions(htmlBuffer) {
  let html = htmlBuffer.toString('utf8');
  // Match href="..." or src="..." where the value is a relative or
  // root-relative path WITHOUT a scheme (skip http://, https://, //).
  const attrRegex = /(\b(?:href|src)=["'])([^"']+?)(["'])/g;
  html = html.replace(attrRegex, (match, prefix, assetPath, quote) => {
    // Skip external / protocol-relative URLs and other URIs.
    if (/^(?:[a-z]+:)?\/\//i.test(assetPath)) return match;
    if (/^(?:data:|#|mailto:|tel:)/i.test(assetPath)) return match;
    // Resolve against public dir (strip leading slash for join safety).
    const rel = assetPath.replace(/^\/+/, '');
    const abs = path.join(PUBLIC_DIR, rel);
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile()) return match;
      return `${prefix}${assetPath}?v=${Math.floor(stat.mtimeMs)}${quote}`;
    } catch {
      return match; // file not found — leave untouched
    }
  });
  return Buffer.from(html, 'utf8');
}

const server = http.createServer(serveStatic);

// ---------------------------------------------------------------------------
// WebSocket signaling server
// ---------------------------------------------------------------------------

const wss = new WebSocketServer({ server, clientTracking: false });

/** @type {Map<string, {ws:import("ws").WebSocket, uuid:string, name:string}>} */
const peers = new Map();

function send(ws, message) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

/** Broadcast the current peer list to every connected client. */
function broadcastPeerList(exceptUuid = null) {
  const list = [...peers.values()].map((p) => ({ uuid: p.uuid, name: p.name }));
  for (const peer of peers.values()) {
    if (peer.uuid === exceptUuid) continue;
    send(peer.ws, { type: 'peers', peers: list });
  }
}

wss.on('connection', (ws) => {
  // A connection is anonymous until it sends `join`.
  let myUuid = null;
  let myName = null;

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return; // ignore malformed payloads
    }

    switch (msg.type) {
      case 'join': {
        // Register this connection under a uuid/name.
        if (!msg.uuid) return;
        myUuid = msg.uuid;
        myName = msg.name || 'Perangkat';
        peers.set(myUuid, { ws, uuid: myUuid, name: myName });
        // Tell everyone (including the newcomer) the full list.
        const list = [...peers.values()].map((p) => ({ uuid: p.uuid, name: p.name }));
        send(ws, { type: 'peers', peers: list });
        broadcastPeerList(myUuid); // others learn about the newcomer
        break;
      }

      case 'rename': {
        if (!myUuid) return;
        myName = msg.name || 'Perangkat';
        const peer = peers.get(myUuid);
        if (peer) peer.name = myName;
        broadcastPeerList(); // everyone gets the refreshed list
        break;
      }

      case 'signal': {
        // Relay a WebRTC signal (offer/answer/ICE candidate) to a target peer.
        const target = peers.get(msg.to);
        if (target) {
          send(target.ws, { type: 'signal', from: myUuid, data: msg.data });
        }
        break;
      }

      default:
        break;
    }
  });

  ws.on('close', () => {
    if (myUuid && peers.has(myUuid)) {
      peers.delete(myUuid);
      broadcastPeerList();
    }
  });

  ws.on('error', () => {
    /* swallow; close handler will clean up */
  });
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

server.listen(PORT, () => {
  const { networkInterfaces } = require('os');
  const nets = networkInterfaces();
  const addresses = ['localhost'];
  for (const list of Object.values(nets)) {
    for (const net of list) {
      if (net.family === 'IPv4' && !net.internal) addresses.push(net.address);
    }
  }
  console.log('\n  siberdrop berjalan 🚀\n');
  console.log('  Buka salah satu alamat ini di perangkat pada jaringan yang sama:');
  for (const addr of addresses) {
    console.log(`    http://${addr}:${PORT}`);
  }
  console.log('\n  Tekan Ctrl+C untuk berhenti.\n');
});
