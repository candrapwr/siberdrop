<div align="center">

# 📤 Siberdrop

**Bagikan file peer-to-peer antar perangkat di jaringan lokal (LAN/WiFi) yang sama.**

Fokus lokal saja — tanpa STUN/TURN server. Ringan, cepat, dan privat: file mengalir langsung antar browser lewat WebRTC.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D18-green.svg)](https://nodejs.org)
[![JavaScript](https://img.shields.io/badge/JavaScript-vanilla-F7DF1E?logo=javascript&logoColor=black)](https://developer.mozilla.org/en-US/docs/Web/JavaScript)
[![WebRTC](https://img.shields.io/badge/WebRTC-P2P-333333?logo=webrtc&logoColor=white)](https://webrtc.org/)
[![Network](https://img.shields.io/badge/network-LAN_only-orange.svg)](#notes-and-limitations)
[![No STUN/TURN](https://img.shields.io/badge/STUN%2FTURN-none-success.svg)](#how-it-works)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](#)
[![Stars](https://img.shields.io/github/stars/candrapwr/siberdrop?style=social&label=Star)](https://github.com/candrapwr/siberdrop/stargazers)

</div>

---

> 🌐 Bagian dari **Ekosistem Siber** — dibangun & dirawat oleh **dataSiberLab**.

Share files **peer-to-peer** between devices on the **same local network (LAN/WiFi)**. Siberdrop is focused on local sharing only, so it does not use STUN/TURN servers and stays lightweight and private.

Files move **directly between browsers** through WebRTC. The Node.js server only handles signaling by matching devices and relaying connection metadata. It never receives, stores, or processes your files.

```
        ┌──────────────────────────────────────┐
        │     Signaling Server (Node.js + ws)  │
        │  • Serve static frontend             │
        │  • Relay WebRTC offer/answer         │
        │  • Broadcast peer join/leave/rename  │
        │  • Never touches files               │
        └────────┬─────────────────────┬───────┘
                 │ WebSocket signaling │
        ┌────────▼──────────┐  ┌───────▼────────────┐
        │   Device A        │  │   Device B         │
        │ RTCPeerConnection │◄─┤ RTCPeerConnection  │
        │ iceServers: []    │  │ iceServers: []     │
        └───────────────────┘  └────────────────────┘
              Files flow directly over P2P host candidates (LAN only)
```

## Features

- **P2P file transfer**: send files directly between devices without a relay server
- **Text messages**: send short text messages between devices
- **Auto-zip**: multiple incoming files are downloaded as a single `.zip`
- **Media preview**: preview images, videos, and audio before or after download
- **Device rename**: names are saved in `localStorage` and persist across reloads
- **Drag and drop**: drop files onto a target device card
- **Wake lock**: keeps the screen awake while a transfer is running
- **Cross-platform**: works in modern browsers such as Chrome, Firefox, Safari, and Edge
- **Private by design**: files never pass through the server and identity data stays local

## Running Locally

Requires **Node.js 18+**.

```bash
cd siberdrop
npm install
npm start
```

When the server starts, it prints the available local addresses:

```text
  siberdrop running

  Open one of these addresses on devices in the same network:
    http://localhost:8080
    http://192.168.1.147:8080

  Press Ctrl+C to stop.
```

Open the **local IP address** such as `http://192.168.1.147:8080` in another device's browser on the same WiFi/network. Devices appear automatically in the grid, then you can click one to send files or messages.

Development mode with auto-restart:

```bash
npm run dev
```

## Configuration

| Environment variable | Default | Description |
|----------------------|---------|-------------|
| `PORT`               | `8080`  | HTTP and WebSocket port |

Example:

```bash
PORT=3000 npm start
```

## How It Works

1. **Signaling**: Each browser opens a WebSocket connection to the Node.js server and registers itself with a UUID and device name. The server broadcasts the device list to all clients.
2. **WebRTC handshake**: When you send something, the browser creates an `RTCPeerConnection` with `iceServers: []`, creates an offer, and relays the offer/answer through the signaling server.
3. **Direct connection**: Since both devices are on the LAN, ICE uses host candidates with local network addresses. No STUN/TURN server is required. Once connected, a DataChannel opens.
4. **Transfer**: Files are streamed in 64 KB chunks with backpressure through `bufferedAmount`. Control messages use JSON, while file chunks use `ArrayBuffer`.
5. **Completion**: The receiver reconstructs the files. A single file is downloaded directly, while multiple files are zipped first. Media previews are shown when supported.

## Project Structure

```text
siberdrop/
├── package.json
├── server.js                  # Static server + WebSocket signaling
├── public/
│   ├── index.html
│   ├── styles.css
│   ├── vendor/
│   │   └── zip-full.min.js    # zip.js UMD bundle for auto-zip
│   └── js/
│       ├── app.js             # Signaling, peer orchestration, transfer, and UI
│       ├── peer-connection.js # RTCPeerConnection wrapper (iceServers: [])
│       └── file-transfer.js   # Chunked send/receive, auto-zip, and preview
└── README.md
```

The frontend uses **ES6 modules** with vanilla HTML, CSS, and JavaScript. No build step is required.

## Notes and Limitations

- **LAN-only by design.** Siberdrop does not use STUN/TURN, so it only works between devices on the same network.
- A **modern browser** with WebRTC DataChannel support is required.
- **mDNS**: Some browsers, especially Chrome, hide local IP addresses through mDNS (`*.local`). It usually still works on LAN. If connection issues occur, try disabling `WebRtcHideLocalIpsWithMdns` in `chrome://flags`.
- **HTTPS vs HTTP**: For local network access, plain HTTP is usually enough on a trusted network. Some features such as wake lock or clipboard access may work better over HTTPS or `localhost`.

## Troubleshooting

| Problem | Solution |
|---------|----------|
| Devices do not appear in the grid | Make sure all devices are on the same WiFi/network and the connection status is online |
| Transfer fails or connects slowly | Refresh both devices and check the browser mDNS setting if needed |
| Download button does not appear | The browser may block automatic downloads; use the manual download button after transfer |
| Device name is not saved | Make sure `localStorage` is not blocked by private browsing or browser settings |

## Developer

Developed by **dataSiberLab**.

Contact: [candrapwr@datasiber.com](mailto:candrapwr@datasiber.com)

## License

**MIT License.** See [LICENSE](./LICENSE). You may use, modify, and distribute this project — including commercially.

---

## 📬 Kontak & Komunitas

<div align="center">

**Dibuat dengan ❤️ oleh [dataSiberLab](https://datasiber.com)** sebagai bagian dari ekosistem Siber.

📧 **Kontak:** [candrapwr@datasiber.com](mailto:candrapwr@datasiber.com)
🌐 **Website:** [datasiber.com](https://datasiber.com)

Siberdrop berguna? ⭐ Star repo-nya!

</div>

<!-- repo: siberdrop · dataSiberLab · 2026 -->
<!-- 2026-07-28T13:26:21Z -->

<!-- updated: 2026-07-28T13:52:09Z -->
