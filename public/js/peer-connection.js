/**
 * peer-connection.js
 * ------------------------------------------------------------------
 * Thin wrapper around RTCPeerConnection for a *single* remote peer.
 *
 * Because siberdrop is LAN-only, we deliberately pass
 *     new RTCPeerConnection({ iceServers: [] })
 * so only "host" ICE candidates (the device's own local IP) are used.
 * No STUN, no TURN — direct connection on the same network.
 *
 * Each Peer wraps one RTCPeerConnection + one ordered DataChannel used
 * for all messages (control JSON + raw file chunks). Connections are
 * created lazily (see PeerManager) the first time a peer is needed.
 * ------------------------------------------------------------------
 */

// The single DataChannel label we use.
const CHANNEL_LABEL = 'siberdrop';

// Empty ICE config -> host candidates only (LAN).
const PC_CONFIG = { iceServers: [] };

export class Peer {
  /**
   * @param {string} uuid       Remote peer id.
   * @param {object} signaler   Object with `sendSignal(to, data)`.
   * @param {function} onMessage Callback fired for every DataChannel message.
   *                             `(data: ArrayBuffer|string) => void`
   * @param {function} onOpen    Called when the data channel becomes open.
   * @param {function} onClose   Called when the peer connection ends.
   */
  constructor(uuid, signaler, { onMessage, onOpen, onClose } = {}) {
    this.uuid = uuid;
    this.signaler = signaler;
    this.onMessage = onMessage;
    this.onOpen = onOpen;
    this.onClose = onClose;

    this.pc = new RTCPeerConnection(PC_CONFIG);
    this.channel = null;

    // Track the ICE gathering promise so we can wait for a complete
    // SDP before sending the offer/answer (simpler than trickling).
    this._iceDone = null;

    this._setupPcEvents();
  }

  _setupPcEvents() {
    // When WE create the data channel (as initiator).
    this.pc.ondatachannel = (event) => {
      this._wireChannel(event.channel);
    };

    this.pc.onicecandidateerror = (e) => {
      // Common on LAN (e.g. mDNS host candidates). Safe to ignore.
      console.debug('[peer] ICE candidate error:', e.errorText || e);
    };

    this.pc.onconnectionstatechange = () => {
      const state = this.pc.connectionState;
      if (state === 'failed' || state === 'closed' || state === 'disconnected') {
        // Give a brief grace for 'disconnected' before tearing down.
        if (state !== 'disconnected') this._handleClose();
      }
    };
  }

  /**
   * Attach a freshly-created or incoming DataChannel and wire its events.
   */
  _wireChannel(channel) {
    this.channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.onopen = () => {
      if (typeof this.onOpen === 'function') this.onOpen();
    };
    channel.onmessage = (event) => {
      if (typeof this.onMessage === 'function') this.onMessage(event.data);
    };
    channel.onclose = () => this._handleClose();
    channel.onerror = (e) => console.debug('[peer] channel error', e);
  }

  _handleClose() {
    if (typeof this.onClose === 'function') this.onClose();
  }

  // ---- Initiator: create offer + data channel ---------------------------

  /** Create the connection as the initiator and wait for the answer. */
  async initiate() {
    // Initiator creates the data channel.
    const channel = this.pc.createDataChannel(CHANNEL_LABEL);
    this._wireChannel(channel);

    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    await this._waitForIce();

    this.signaler.sendSignal(this.uuid, { sdp: this.pc.localDescription });

    // The remote answer arrives via handleSignal().
  }

  // ---- Receiver: respond to offer with answer ---------------------------

  async _handleOffer(sdp) {
    await this.pc.setRemoteDescription(sdp);
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    await this._waitForIce();

    this.signaler.sendSignal(this.uuid, { sdp: this.pc.localDescription });
  }

  // ---- Incoming ICE candidates -----------------------------------------

  async _handleCandidate(candidate) {
    try {
      await this.pc.addIceCandidate(candidate);
    } catch (err) {
      // Often harmless when candidate arrives before remote description.
      console.debug('[peer] addIceCandidate failed:', err.message);
    }
  }

  /** Route an incoming signaling message from the server to this peer. */
  handleSignal(data) {
    if (!data) return;
    if (data.sdp) {
      if (data.sdp.type === 'offer') this._handleOffer(data.sdp);
      // Answers don't need handling here beyond setRemoteDescription.
      else this.pc.setRemoteDescription(data.sdp).catch(() => {});
    } else if (data.candidate) {
      this._handleCandidate(data.candidate);
    }
  }

  // ---- ICE gathering helper --------------------------------------------

  _waitForIce() {
    if (this.pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      const check = () => {
        if (this.pc.iceGatheringState === 'complete') {
          this.pc.removeEventListener('icegatheringstatechange', check);
          resolve();
        }
      };
      this.pc.addEventListener('icegatheringstatechange', check);
      // Safety timeout: don't block forever if gathering stalls.
      setTimeout(resolve, 2000);
    });
  }

  // ---- Sending ---------------------------------------------------------

  /**
   * Send data over the channel with a simple bufferedAmount backpressure.
   * Resolves when the data has been queued.
   */
  send(data) {
    if (!this.channel || this.channel.readyState !== 'open') {
      throw new Error('Data channel not open');
    }
    this.channel.send(data);
  }

  /** Wait until the buffered amount drains below the threshold. */
  async waitForDrain(threshold = 4 * 1024 * 1024 /* 4MB */) {
    if (!this.channel) return;
    if (this.channel.bufferedAmount < threshold) return;
    return new Promise((resolve) => {
      const handler = () => {
        if (this.channel.bufferedAmount < threshold) {
          this.channel.removeEventListener('bufferedamountlow', handler);
          resolve();
        }
      };
      this.channel.bufferedAmountLowThreshold = threshold;
      this.channel.addEventListener('bufferedamountlow', handler);
    });
  }

  /** Resolve when the data channel becomes open (with a timeout fallback). */
  async waitForOpen(timeoutMs = 15000) {
    if (this.isOpen()) return;
    return new Promise((resolve, reject) => {
      let settled = false;
      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onFail = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('Peer connection failed/closed before opening'));
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.pc.removeEventListener('connectionstatechange', onStateChange);
        if (this.channel) this.channel.removeEventListener('open', onOpen);
      };
      const onStateChange = () => {
        const st = this.pc.connectionState;
        if (st === 'failed' || st === 'closed') onFail();
        else if (st === 'connected' && this.isOpen()) onOpen();
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.isOpen()) resolve();
        else reject(new Error('Timed out waiting for peer connection'));
      }, timeoutMs);

      // Listen on both the channel (if it exists yet) and the pc state.
      if (this.channel) this.channel.addEventListener('open', onOpen);
      this.pc.addEventListener('connectionstatechange', onStateChange);
    });
  }

  isOpen() {
    return this.channel && this.channel.readyState === 'open';
  }

  close() {
    try {
      if (this.channel) this.channel.close();
    } catch {}
    try {
      this.pc.close();
    } catch {}
  }
}

/**
 * PeerManager keeps a map of Peer instances keyed by uuid and decides
 * who initiates the connection to avoid the "glare" problem (both sides
 * creating offers at once): the side that *wants* to send initiates.
 */
export class PeerManager {
  constructor({ signaler, onMessage, onPeerOpen, onPeerClose }) {
    this.signaler = signaler;
    this.onMessage = onMessage;
    this.onPeerOpen = onPeerOpen;
    this.onPeerClose = onPeerClose;
    /** @type {Map<string, Peer>} */
    this.peers = new Map();
  }

  _ensurePeer(uuid) {
    let peer = this.peers.get(uuid);
    if (!peer) {
      peer = new Peer(uuid, this.signaler, {
        onMessage: (data) => this.onMessage(uuid, data),
        onOpen: () => {
          if (typeof this.onPeerOpen === 'function') this.onPeerOpen(uuid);
        },
        onClose: () => {
          this.peers.delete(uuid);
          if (typeof this.onPeerClose === 'function') this.onPeerClose(uuid);
        },
      });
      this.peers.set(uuid, peer);
    }
    return peer;
  }

  /** Incoming signal for a peer — create wrapper on demand. */
  routeSignal(fromUuid, data) {
    const peer = this._ensurePeer(fromUuid);
    peer.handleSignal(data);
  }

  /**
   * Open a connection to `uuid` (as initiator) and resolve once the
   * data channel is actually open (not just after the offer is sent).
   */
  async connect(uuid) {
    const peer = this._ensurePeer(uuid);
    if (peer.isOpen()) return peer;

    // One promise covering the whole handshake: start initiation, then
    // wait for the DataChannel `open` event (or a timeout/error).
    if (!peer._connecting) {
      peer._connecting = (async () => {
        await peer.initiate();
        if (peer.isOpen()) return peer;
        await peer.waitForOpen(15000);
        return peer;
      })().catch((err) => {
        peer._connecting = null;
        throw err;
      });
    }
    await peer._connecting;
    return peer;
  }

  has(uuid) {
    return this.peers.has(uuid) && this.peers.get(uuid).isOpen();
  }

  remove(uuid) {
    const peer = this.peers.get(uuid);
    if (peer) {
      peer.close();
      this.peers.delete(uuid);
    }
  }

  closeAll() {
    for (const peer of this.peers.values()) peer.close();
    this.peers.clear();
  }
}
