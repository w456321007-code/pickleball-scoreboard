/**
 * PickleVision Multi-Camera & Scoreboard Room Sync Hub
 *
 * Enables 2+ phones to pair via QR code / 6-char room code:
 * - Host (主控台): Manages official score, fuses vision events from Left-Half & Right-Half cameras,
 *   deduplicates cross-camera triggers, and broadcasts live scoreboard snapshots to all nodes.
 * - Camera Node (左半場鏡頭 / 右半場鏡頭): Runs local Canvas CV focused on its assigned half-court,
 *   sends lightweight JSON vision events + instant bounce replay snapshots to Host, and mirrors live score.
 *
 * Transport:
 * - Native WebRTC DataChannel (P2P low-latency) bootstrapped via MQTT-over-WSS signaling
 * - Automatic WSS JSON relay fallback if cellular NAT blocks WebRTC UDP
 * - BroadcastChannel instant 0ms bridge for same-device multi-tab testing
 */

import { MqttLiteClient } from './mqtt-lite.js';

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateRoomCode(length = 6) {
  let code = '';
  for (let i = 0; i < length; i++) {
    code += ROOM_CHARS[Math.floor(Math.random() * ROOM_CHARS.length)];
  }
  return code;
}

export function normalizeRoomCode(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);
}

export function roleDisplayName(role) {
  switch (role) {
    case 'host':
      return '主控計分板';
    case 'left_half':
      return '左半場鏡頭';
    case 'right_half':
      return '右半場鏡頭';
    default:
      return '單機模式';
  }
}

export class MultiCamSync {
  constructor(options = {}) {
    this.deviceId = `dev_${Math.random().toString(36).slice(2, 9)}`;
    this.role = 'standalone'; // 'standalone' | 'host' | 'left_half' | 'right_half'
    this.roomCode = '';
    this.connectionState = 'idle'; // 'idle' | 'connecting' | 'connected' | 'reconnecting'

    this.mqtt = null;
    this.bc = null;
    this.peers = new Map(); // peerId -> { id, role, lastSeen, transport, pc, dc, rttMs }
    this.seenEvents = new Map(); // eventId -> timestamp (dedupe)
    this.heartbeatTimer = null;
    this.pruneTimer = null;

    this.onStatusChange = options.onStatusChange || (() => {});
    this.onRemoteVisionEvent = options.onRemoteVisionEvent || (() => {});
    this.onRemoteScoreSync = options.onRemoteScoreSync || (() => {});
    this.onHostStateRequest = options.onHostStateRequest || (() => null);
  }

  get topicBase() {
    return `picklevision/v1/room/${this.roomCode}`;
  }

  get isActive() {
    return this.role !== 'standalone' && Boolean(this.roomCode);
  }

  getPeerList() {
    const now = Date.now();
    return Array.from(this.peers.values())
      .filter((p) => now - p.lastSeen < 16000)
      .map((p) => ({
        id: p.id,
        role: p.role,
        roleLabel: roleDisplayName(p.role),
        transport: p.dc?.readyState === 'open' ? 'WebRTC P2P' : p.transport || 'WSS',
        rttMs: p.rttMs,
      }));
  }

  startHost(customCode = '') {
    const code = normalizeRoomCode(customCode) || generateRoomCode(6);
    this._connectRoom(code, 'host');
    return code;
  }

  joinAsCamera(roomCode, role = 'left_half') {
    const code = normalizeRoomCode(roomCode);
    if (code.length < 4) {
      throw new Error('請輸入至少 4 碼的房間代碼');
    }
    const validRole = role === 'right_half' ? 'right_half' : 'left_half';
    this._connectRoom(code, validRole);
    return code;
  }

  leave() {
    clearInterval(this.heartbeatTimer);
    clearInterval(this.pruneTimer);

    if (this.isActive) {
      this._sendRaw({ type: 'bye', from: this.deviceId });
    }

    for (const peer of this.peers.values()) {
      this._closePeerConnection(peer);
    }
    this.peers.clear();

    if (this.mqtt) {
      this.mqtt.disconnect();
      this.mqtt = null;
    }
    if (this.bc) {
      this.bc.close();
      this.bc = null;
    }

    this.role = 'standalone';
    this.roomCode = '';
    this.connectionState = 'idle';
    this._emitStatus();
  }

  /**
   * Called by Camera Node when local VisionEngine detects a bounce OUT, double bounce, or gesture.
   */
  sendVisionEvent(visionEvent) {
    if (!this.isActive || this.role === 'host') return false;
    const msg = {
      type: 'vision_event',
      eventId: `${this.deviceId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      from: this.deviceId,
      role: this.role,
      sentAt: Date.now(),
      event: visionEvent,
    };
    return this._broadcastData(msg);
  }

  /**
   * Called by Host whenever score/sides/rules change so all Camera Nodes stay synced.
   */
  broadcastScoreSnapshot(snapshot) {
    if (!this.isActive || this.role !== 'host') return;
    const compact = {
      mode: snapshot.mode,
      targetScore: snapshot.targetScore,
      winByTwo: snapshot.winByTwo,
      scores: snapshot.scores,
      servingTeam: snapshot.servingTeam,
      serverNumber: snapshot.serverNumber,
      sides: snapshot.sides,
      teams: snapshot.teams,
      winner: snapshot.winner,
      callout: snapshot.callout,
      serviceCourt: snapshot.serviceCourt,
      gamePoint: snapshot.gamePoint,
    };
    this._broadcastData({
      type: 'score_sync',
      from: this.deviceId,
      sentAt: Date.now(),
      snapshot: compact,
    });
  }

  _connectRoom(code, role) {
    this.leave();
    this.roomCode = code;
    this.role = role;
    this.connectionState = 'connecting';
    this._emitStatus();

    // 1. Same-device instant multi-tab bridge
    if (typeof BroadcastChannel !== 'undefined') {
      this.bc = new BroadcastChannel(`picklevision_room_${code}`);
      this.bc.onmessage = (ev) => {
        if (ev.data && ev.data.from !== this.deviceId) {
          this._handleIncoming(ev.data, '本機分頁');
        }
      };
    }

    // 2. Cross-phone WSS MQTT signaling + fallback transport
    this.mqtt = new MqttLiteClient({
      clientId: `pv_${code}_${this.deviceId}`,
      onStateChange: (st) => {
        this.connectionState = st;
        if (st === 'connected') {
          this._announcePresence();
        }
        this._emitStatus();
      },
      onMessage: (_topic, payloadStr) => {
        try {
          const msg = JSON.parse(payloadStr);
          if (msg && msg.from !== this.deviceId) {
            this._handleIncoming(msg, 'WSS');
          }
        } catch {
          // ignore malformed messages
        }
      },
    });
    this.mqtt.subscribe(`${this.topicBase}/bus`);
    this.mqtt.connect();

    // Periodic heartbeat & peer cleanup
    this.heartbeatTimer = setInterval(() => this._announcePresence(), 4500);
    this.pruneTimer = setInterval(() => {
      const now = Date.now();
      let changed = false;
      for (const [id, peer] of this.peers.entries()) {
        if (now - peer.lastSeen > 16000) {
          this._closePeerConnection(peer);
          this.peers.delete(id);
          changed = true;
        }
      }
      // Clean dedupe cache
      for (const [evId, ts] of this.seenEvents.entries()) {
        if (now - ts > 15000) this.seenEvents.delete(evId);
      }
      if (changed) this._emitStatus();
    }, 5000);

    // Immediate local announce (for BroadcastChannel)
    setTimeout(() => this._announcePresence(), 150);
  }

  _announcePresence() {
    if (!this.isActive) return;
    this._sendRaw({
      type: 'hello',
      from: this.deviceId,
      role: this.role,
      sentAt: Date.now(),
    });
  }

  _sendRaw(msg) {
    let sent = false;
    if (this.bc) {
      try {
        this.bc.postMessage(msg);
        sent = true;
      } catch {}
    }
    if (this.mqtt && this.mqtt.connected) {
      sent = this.mqtt.publish(`${this.topicBase}/bus`, msg) || sent;
    }
    return sent;
  }

  /**
   * Prefer open WebRTC P2P DataChannels when available, falling back to WSS/BroadcastChannel.
   */
  _broadcastData(msg) {
    let sentViaRtc = false;
    const str = JSON.stringify(msg);
    for (const peer of this.peers.values()) {
      if (peer.dc && peer.dc.readyState === 'open') {
        try {
          peer.dc.send(str);
          sentViaRtc = true;
        } catch {}
      }
    }
    // Also mirror over WSS/BC if any peer does not yet have an open DataChannel
    const allHaveRtc =
      this.peers.size > 0 &&
      Array.from(this.peers.values()).every((p) => p.dc && p.dc.readyState === 'open');
    if (!allHaveRtc) {
      this._sendRaw(msg);
    }
    return sentViaRtc || this.mqtt?.connected || Boolean(this.bc);
  }

  _handleIncoming(msg, transport) {
    if (!msg || msg.from === this.deviceId) return;
    if (msg.to && msg.to !== this.deviceId) return;

    const now = Date.now();
    if (msg.type === 'bye') {
      const peer = this.peers.get(msg.from);
      if (peer) {
        this._closePeerConnection(peer);
        this.peers.delete(msg.from);
        this._emitStatus();
      }
      return;
    }

    // Track peer presence
    let peer = this.peers.get(msg.from);
    const isNewPeer = !peer;
    if (!peer && msg.role) {
      peer = {
        id: msg.from,
        role: msg.role,
        lastSeen: now,
        transport,
        pc: null,
        dc: null,
        rttMs: null,
      };
      this.peers.set(msg.from, peer);
    } else if (peer) {
      peer.lastSeen = now;
      if (msg.role) peer.role = msg.role;
      if (transport === 'WebRTC P2P' || peer.transport !== 'WebRTC P2P') {
        peer.transport = transport;
      }
    }

    if (msg.type === 'hello') {
      if (isNewPeer) {
        this._announcePresence();
        // Host initiates WebRTC DataChannel to each newly discovered Camera Node
        if (this.role === 'host' && msg.role !== 'host' && transport === 'WSS') {
          this._initiateWebRtcOffer(msg.from);
        }
        if (this.role === 'host') {
          const snap = this.onHostStateRequest();
          if (snap) this.broadcastScoreSnapshot(snap);
        }
        this._emitStatus();
      }
      return;
    }

    if (msg.type === 'rtc_offer') {
      this._handleWebRtcOffer(msg.from, msg.sdp);
      return;
    }

    if (msg.type === 'rtc_answer') {
      this._handleWebRtcAnswer(msg.from, msg.sdp);
      return;
    }

    if (msg.type === 'rtc_ice') {
      this._handleWebRtcIce(msg.from, msg.candidate);
      return;
    }

    if (msg.type === 'vision_event' && this.role === 'host') {
      if (msg.eventId && this.seenEvents.has(msg.eventId)) return;
      if (msg.eventId) this.seenEvents.set(msg.eventId, now);

      const latency = msg.sentAt ? Math.max(1, now - msg.sentAt) : null;
      if (peer && latency !== null && latency < 10000) {
        peer.rttMs = latency;
      }
      this.onRemoteVisionEvent(msg.event, {
        from: msg.from,
        role: msg.role,
        roleLabel: roleDisplayName(msg.role),
        transport,
        latencyMs: latency,
      });
      this._emitStatus();
      return;
    }

    if (msg.type === 'score_sync' && this.role !== 'host') {
      this.onRemoteScoreSync(msg.snapshot);
    }
  }

  async _initiateWebRtcOffer(peerId) {
    if (typeof RTCPeerConnection === 'undefined') return;
    const peer = this.peers.get(peerId);
    if (!peer || peer.pc) return;

    try {
      const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      peer.pc = pc;

      const dc = pc.createDataChannel('picklevision', { ordered: true });
      this._attachDataChannel(peer, dc);

      pc.onicecandidate = (e) => {
        if (e.candidate) {
          this._sendRaw({
            type: 'rtc_ice',
            from: this.deviceId,
            to: peerId,
            candidate: e.candidate.toJSON(),
          });
        }
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this._sendRaw({
        type: 'rtc_offer',
        from: this.deviceId,
        to: peerId,
        role: this.role,
        sdp: pc.localDescription,
      });
    } catch {
      // Gracefully continue with WSS transport
    }
  }

  async _handleWebRtcOffer(peerId, sdp) {
    if (typeof RTCPeerConnection === 'undefined') return;
    let peer = this.peers.get(peerId);
    if (!peer) {
      peer = { id: peerId, role: 'host', lastSeen: Date.now(), transport: 'WSS', pc: null, dc: null, rttMs: null };
      this.peers.set(peerId, peer);
    }
    if (peer.pc) this._closePeerConnection(peer);

    try {
      const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      peer.pc = pc;
      pc.ondatachannel = (ev) => this._attachDataChannel(peer, ev.channel);
      pc.onicecandidate = (e) => {
        if (e.candidate) {
          this._sendRaw({
            type: 'rtc_ice',
            from: this.deviceId,
            to: peerId,
            candidate: e.candidate.toJSON(),
          });
        }
      };

      await pc.setRemoteDescription(new RTCSessionDescription(sdp));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this._sendRaw({
        type: 'rtc_answer',
        from: this.deviceId,
        to: peerId,
        role: this.role,
        sdp: pc.localDescription,
      });
    } catch {
      // Fallback remains active
    }
  }

  async _handleWebRtcAnswer(peerId, sdp) {
    const peer = this.peers.get(peerId);
    if (!peer?.pc) return;
    try {
      if (peer.pc.signalingState === 'have-local-offer') {
        await peer.pc.setRemoteDescription(new RTCSessionDescription(sdp));
      }
    } catch {}
  }

  async _handleWebRtcIce(peerId, candidate) {
    const peer = this.peers.get(peerId);
    if (!peer?.pc || !candidate) return;
    try {
      await peer.pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch {}
  }

  _attachDataChannel(peer, dc) {
    peer.dc = dc;
    dc.onopen = () => {
      peer.transport = 'WebRTC P2P';
      this._emitStatus();
      if (this.role === 'host') {
        const snap = this.onHostStateRequest();
        if (snap) this.broadcastScoreSnapshot(snap);
      }
    };
    dc.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        this._handleIncoming(msg, 'WebRTC P2P');
      } catch {}
    };
    dc.onclose = () => {
      peer.transport = 'WSS';
      this._emitStatus();
    };
  }

  _closePeerConnection(peer) {
    try {
      peer.dc?.close();
    } catch {}
    try {
      peer.pc?.close();
    } catch {}
    peer.dc = null;
    peer.pc = null;
  }

  _emitStatus() {
    this.onStatusChange({
      role: this.role,
      roleLabel: roleDisplayName(this.role),
      roomCode: this.roomCode,
      connectionState: this.connectionState,
      peers: this.getPeerList(),
    });
  }
}
