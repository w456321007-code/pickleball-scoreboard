/**
 * Minimal Zero-Dependency MQTT 3.1.1 over WebSocket Client (Browser & Node.js)
 * Used for lightweight room signaling (WebRTC SDP/ICE exchange) and NAT-resilient JSON sync.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encodeRemainingLength(len) {
  const bytes = [];
  let x = len;
  do {
    let digit = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) digit |= 0x80;
    bytes.push(digit);
  } while (x > 0);
  return bytes;
}

function encodeString(str) {
  const utf8 = textEncoder.encode(str);
  const out = new Uint8Array(2 + utf8.length);
  out[0] = (utf8.length >> 8) & 0xff;
  out[1] = utf8.length & 0xff;
  out.set(utf8, 2);
  return out;
}

function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function buildPacket(headerByte, body) {
  const lenBytes = new Uint8Array(encodeRemainingLength(body.length));
  return concatBytes([new Uint8Array([headerByte]), lenBytes, body]);
}

function buildConnectPacket(clientId, keepAliveSec = 30) {
  const proto = encodeString('MQTT');
  const flags = new Uint8Array([0x04, 0x02, (keepAliveSec >> 8) & 0xff, keepAliveSec & 0xff]);
  const cid = encodeString(clientId);
  return buildPacket(0x10, concatBytes([proto, flags, cid]));
}

function buildSubscribePacket(packetId, topic) {
  const pid = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
  const t = encodeString(topic);
  const qos = new Uint8Array([0x00]);
  return buildPacket(0x82, concatBytes([pid, t, qos]));
}

function buildPublishPacket(topic, payloadStr) {
  const t = encodeString(topic);
  const payload = textEncoder.encode(payloadStr);
  return buildPacket(0x30, concatBytes([t, payload]));
}

const PINGREQ_PACKET = new Uint8Array([0xc0, 0x00]);

export const DEFAULT_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];

export class MqttLiteClient {
  constructor(options = {}) {
    this.brokers = options.brokers || DEFAULT_BROKERS;
    this.clientId = options.clientId || `pv_${Math.random().toString(36).slice(2, 10)}`;
    this.onMessage = options.onMessage || (() => {});
    this.onStateChange = options.onStateChange || (() => {});

    this.ws = null;
    this.connected = false;
    this.closedByUser = false;
    this.brokerIdx = 0;
    this.packetId = 1;
    this.subscriptions = new Set();
    this.rxBuffer = new Uint8Array(0);
    this.pingTimer = null;
    this.reconnectTimer = null;
  }

  connect() {
    this.closedByUser = false;
    this._openSocket();
  }

  disconnect() {
    this.closedByUser = true;
    this.connected = false;
    clearInterval(this.pingTimer);
    clearTimeout(this.reconnectTimer);
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.onStateChange('disconnected');
  }

  subscribe(topic) {
    this.subscriptions.add(topic);
    if (this.connected && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(buildSubscribePacket(this.packetId++, topic));
    }
  }

  publish(topic, payloadObj) {
    if (!this.connected || this.ws?.readyState !== WebSocket.OPEN) return false;
    const str = typeof payloadObj === 'string' ? payloadObj : JSON.stringify(payloadObj);
    try {
      this.ws.send(buildPublishPacket(topic, str));
      return true;
    } catch {
      return false;
    }
  }

  _openSocket() {
    if (this.closedByUser) return;
    const url = this.brokers[this.brokerIdx % this.brokers.length];
    this.onStateChange('connecting');

    try {
      const ws = new WebSocket(url, 'mqtt');
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      this.rxBuffer = new Uint8Array(0);

      ws.onopen = () => {
        if (this.ws !== ws) return;
        ws.send(buildConnectPacket(this.clientId, 25));
      };

      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        const chunk = new Uint8Array(ev.data);
        this.rxBuffer = concatBytes([this.rxBuffer, chunk]);
        this._drainBuffer();
      };

      ws.onerror = () => {
        // onclose handles reconnect / broker rotation
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.connected = false;
        clearInterval(this.pingTimer);
        if (!this.closedByUser) {
          this.brokerIdx += 1;
          this.onStateChange('reconnecting');
          this.reconnectTimer = setTimeout(() => this._openSocket(), 2200);
        }
      };
    } catch {
      this.brokerIdx += 1;
      this.reconnectTimer = setTimeout(() => this._openSocket(), 2500);
    }
  }

  _drainBuffer() {
    while (this.rxBuffer.length >= 2) {
      const header = this.rxBuffer[0];
      const pktType = header >> 4;

      // Decode variable-length remaining length
      let multiplier = 1;
      let remLen = 0;
      let pos = 1;
      let incomplete = false;
      while (true) {
        if (pos >= this.rxBuffer.length) {
          incomplete = true;
          break;
        }
        const byte = this.rxBuffer[pos++];
        remLen += (byte & 0x7f) * multiplier;
        if ((byte & 0x80) === 0) break;
        multiplier *= 128;
        if (pos > 5) return;
      }
      if (incomplete || this.rxBuffer.length < pos + remLen) return;

      const body = this.rxBuffer.slice(pos, pos + remLen);
      this.rxBuffer = this.rxBuffer.slice(pos + remLen);

      if (pktType === 2) {
        // CONNACK
        if (body[1] === 0) {
          this.connected = true;
          this.onStateChange('connected');
          for (const t of this.subscriptions) {
            this.ws.send(buildSubscribePacket(this.packetId++, t));
          }
          clearInterval(this.pingTimer);
          this.pingTimer = setInterval(() => {
            if (this.ws?.readyState === WebSocket.OPEN) {
              this.ws.send(PINGREQ_PACKET);
            }
          }, 20000);
        }
      } else if (pktType === 3) {
        // PUBLISH
        const qos = (header >> 1) & 0x03;
        const topicLen = (body[0] << 8) | body[1];
        const topic = textDecoder.decode(body.slice(2, 2 + topicLen));
        const payloadStart = 2 + topicLen + (qos > 0 ? 2 : 0);
        const payloadStr = textDecoder.decode(body.slice(payloadStart));
        this.onMessage(topic, payloadStr);
      }
    }
  }
}
