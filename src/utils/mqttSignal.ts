// Lightweight zero-dependency MQTT 3.1.1 over WebSocket signaling client
// with parallel multi-broker redundancy, PINGRESP watchdog (critical for iOS Safari wake),
// per-handler deduplication, and AES-GCM-256 helpers for encrypted paired-device signaling.
// NOTE: Only ephemeral discovery/signaling metadata (never files, text, or raw IPs) passes here.

export const DEFAULT_BROKERS = [
  'wss://test.mosquitto.org:8081/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://broker.emqx.io:8084/mqtt',
] as const;

const CONNECT_TIMEOUT_MS = 6000;
const KEEPALIVE_SECONDS = 25;
const PING_INTERVAL_MS = 18000;
const PING_TIMEOUT_MS = 10000;
const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000] as const;
const DEDUP_TTL_MS = 30000;
const DEDUP_MAX_ENTRIES = 256;

export type MessageHandler = (topic: string, payload: string, retained: boolean) => void;
export type StatusHandler = (connected: boolean) => void;

export interface MqttSignalTransport {
  isConnected(): boolean;
  onStatusChange(cb: StatusHandler): () => void;
  subscribe(topic: string, handler: MessageHandler): () => void;
  publish(topic: string, payload: string, retain?: boolean): boolean;
  ensureConnected(): void;
  destroy(): void;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encodeVarLength(value: number): number[] {
  const bytes: number[] = [];
  let x = value;
  do {
    let digit = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) digit |= 0x80;
    bytes.push(digit);
  } while (x > 0);
  return bytes;
}

function encodeUtf8String(value: string): number[] {
  const encoded = textEncoder.encode(value);
  return [(encoded.length >> 8) & 0xff, encoded.length & 0xff, ...encoded];
}

function buildConnectPacket(clientId: string): Uint8Array<ArrayBuffer> {
  // Protocol Name "MQTT", Level 4 (3.1.1), Clean Session = 0x02, Keep Alive
  const variableHeader = [
    ...encodeUtf8String('MQTT'),
    0x04,
    0x02,
    (KEEPALIVE_SECONDS >> 8) & 0xff,
    KEEPALIVE_SECONDS & 0xff,
  ];
  const payload = encodeUtf8String(clientId);
  const body = [...variableHeader, ...payload];
  return new Uint8Array([0x10, ...encodeVarLength(body.length), ...body]);
}

function buildSubscribePacket(packetId: number, topic: string): Uint8Array<ArrayBuffer> {
  const body = [(packetId >> 8) & 0xff, packetId & 0xff, ...encodeUtf8String(topic), 0x00];
  return new Uint8Array([0x82, ...encodeVarLength(body.length), ...body]);
}

function buildUnsubscribePacket(packetId: number, topic: string): Uint8Array<ArrayBuffer> {
  const body = [(packetId >> 8) & 0xff, packetId & 0xff, ...encodeUtf8String(topic)];
  return new Uint8Array([0xa2, ...encodeVarLength(body.length), ...body]);
}

function buildPublishPacket(
  topic: string,
  payload: string,
  retain = false
): Uint8Array<ArrayBuffer> {
  const body = [...encodeUtf8String(topic), ...textEncoder.encode(payload)];
  const header = retain ? 0x31 : 0x30;
  return new Uint8Array([header, ...encodeVarLength(body.length), ...body]);
}

function buildPingReqPacket(): Uint8Array<ArrayBuffer> {
  return new Uint8Array([0xc0, 0x00]);
}

function buildDisconnectPacket(): Uint8Array<ArrayBuffer> {
  return new Uint8Array([0xe0, 0x00]);
}

function makeClientId(): string {
  const rand = Math.random().toString(36).slice(2, 12);
  return `2cd_${Date.now().toString(36).slice(-5)}_${rand}`;
}

export class MqttSignalClient implements MqttSignalTransport {
  private readonly brokers: readonly string[];
  private ws: WebSocket | null = null;
  private brokerIndex = 0;
  private connected = false;
  private destroyed = false;
  private packetIdCounter = 1;
  private reconnectAttempt = 0;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private awaitingPingResp = false;
  private listeners = new Map<string, Set<MessageHandler>>();
  private statusListeners = new Set<StatusHandler>();
  private rxBuffer: Uint8Array = new Uint8Array(0);

  constructor(brokers: readonly string[] = DEFAULT_BROKERS) {
    this.brokers = brokers;
    this.openSocket();
  }

  private nextPacketId(): number {
    this.packetIdCounter = (this.packetIdCounter % 65534) + 1;
    return this.packetIdCounter;
  }

  private clearTimers(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pingTimeoutTimer) {
      clearTimeout(this.pingTimeoutTimer);
      this.pingTimeoutTimer = null;
    }
    this.awaitingPingResp = false;
  }

  private emitStatus(connected: boolean): void {
    if (this.connected === connected) return;
    this.connected = connected;
    this.statusListeners.forEach((cb) => {
      try {
        cb(connected);
      } catch {
        // Ignore listener error
      }
    });
  }

  private scheduleReconnect(switchBroker: boolean): void {
    if (this.destroyed) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (switchBroker && this.brokers.length > 1) {
      this.brokerIndex = (this.brokerIndex + 1) % this.brokers.length;
    }
    const delay =
      RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }

  private forceCloseDeadSocket(): void {
    const ws = this.ws;
    if (!ws) return;
    try {
      ws.close();
    } catch {
      // Ignore
    }
  }

  private sendPing(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.awaitingPingResp) return;
    this.awaitingPingResp = true;
    const sent = this.sendRaw(buildPingReqPacket());
    if (!sent) {
      this.awaitingPingResp = false;
      this.forceCloseDeadSocket();
      return;
    }
    if (this.pingTimeoutTimer) clearTimeout(this.pingTimeoutTimer);
    this.pingTimeoutTimer = setTimeout(() => {
      if (this.awaitingPingResp) {
        this.awaitingPingResp = false;
        this.forceCloseDeadSocket();
      }
    }, PING_TIMEOUT_MS);
  }

  private openSocket(): void {
    if (this.destroyed || typeof WebSocket === 'undefined') return;
    this.clearTimers();
    this.rxBuffer = new Uint8Array(0);

    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
    }

    const url = this.brokers[this.brokerIndex];
    let ws: WebSocket;
    try {
      ws = new WebSocket(url, ['mqtt']);
      ws.binaryType = 'arraybuffer';
    } catch {
      this.scheduleReconnect(true);
      return;
    }
    this.ws = ws;

    this.connectTimer = setTimeout(() => {
      if (this.ws === ws && !this.connected) {
        try {
          ws.close();
        } catch {
          // Ignore
        }
      }
    }, CONNECT_TIMEOUT_MS);

    ws.onopen = () => {
      if (this.destroyed || this.ws !== ws) return;
      try {
        ws.send(buildConnectPacket(makeClientId()));
      } catch {
        this.scheduleReconnect(true);
      }
    };

    ws.onmessage = (event) => {
      if (this.destroyed || this.ws !== ws) return;
      if (event.data instanceof ArrayBuffer) {
        this.handleChunk(new Uint8Array(event.data));
      } else if (typeof Blob !== 'undefined' && event.data instanceof Blob) {
        void event.data.arrayBuffer().then((buf) => {
          if (!this.destroyed && this.ws === ws) {
            this.handleChunk(new Uint8Array(buf));
          }
        });
      }
    };

    ws.onerror = () => {
      // Handled in onclose
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.clearTimers();
      this.ws = null;
      const wasConnected = this.connected;
      this.emitStatus(false);
      if (!this.destroyed) {
        this.scheduleReconnect(!wasConnected);
      }
    };
  }

  private handleChunk(chunk: Uint8Array): void {
    if (this.rxBuffer.byteLength === 0) {
      this.rxBuffer = chunk;
    } else {
      const merged = new Uint8Array(this.rxBuffer.byteLength + chunk.byteLength);
      merged.set(this.rxBuffer, 0);
      merged.set(chunk, this.rxBuffer.byteLength);
      this.rxBuffer = merged;
    }

    let offset = 0;
    while (offset + 2 <= this.rxBuffer.byteLength) {
      const fixedHeader = this.rxBuffer[offset];
      let lenIdx = offset + 1;
      let multiplier = 1;
      let remainingLength = 0;
      let gotLen = false;

      while (lenIdx < this.rxBuffer.byteLength) {
        const digit = this.rxBuffer[lenIdx++];
        remainingLength += (digit & 0x7f) * multiplier;
        if ((digit & 0x80) === 0) {
          gotLen = true;
          break;
        }
        multiplier *= 128;
        if (multiplier > 128 * 128 * 128) {
          this.rxBuffer = new Uint8Array(0);
          return;
        }
      }

      if (!gotLen || lenIdx + remainingLength > this.rxBuffer.byteLength) {
        break;
      }

      const body = this.rxBuffer.subarray(lenIdx, lenIdx + remainingLength);
      this.handlePacket(fixedHeader, body);
      offset = lenIdx + remainingLength;
    }

    this.rxBuffer = offset === 0 ? this.rxBuffer : this.rxBuffer.slice(offset);
  }

  private handlePacket(fixedHeader: number, body: Uint8Array): void {
    const packetType = fixedHeader & 0xf0;

    // CONNACK
    if (packetType === 0x20) {
      if (body.length >= 2 && body[1] === 0x00) {
        if (this.connectTimer) {
          clearTimeout(this.connectTimer);
          this.connectTimer = null;
        }
        this.reconnectAttempt = 0;

        // Resubscribe all active topics BEFORE emitting connected so listeners
        // that publish immediately after CONNACK never race ahead of SUBSCRIBE.
        this.listeners.forEach((_handlers, topic) => {
          this.sendRaw(buildSubscribePacket(this.nextPacketId(), topic));
        });

        this.emitStatus(true);

        if (this.pingTimer) clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => {
          this.sendPing();
        }, PING_INTERVAL_MS);
      } else {
        this.forceCloseDeadSocket();
      }
      return;
    }

    // PINGRESP
    if (packetType === 0xd0) {
      this.awaitingPingResp = false;
      if (this.pingTimeoutTimer) {
        clearTimeout(this.pingTimeoutTimer);
        this.pingTimeoutTimer = null;
      }
      return;
    }

    // PUBLISH
    if (packetType === 0x30) {
      if (body.length < 2) return;
      const retained = (fixedHeader & 0x01) === 0x01;
      const qos = (fixedHeader >> 1) & 0x03;
      const topicLen = (body[0] << 8) | body[1];
      let idx = 2;
      if (idx + topicLen > body.length) return;
      const topic = textDecoder.decode(body.subarray(idx, idx + topicLen));
      idx += topicLen;
      if (qos > 0) {
        if (idx + 2 > body.length) return;
        idx += 2;
      }
      const payload = textDecoder.decode(body.subarray(idx));
      const handlers = this.listeners.get(topic);
      if (handlers) {
        handlers.forEach((cb) => {
          try {
            cb(topic, payload, retained);
          } catch {
            // Ignore handler errors
          }
        });
      }
      return;
    }
  }

  private sendRaw(packet: Uint8Array<ArrayBuffer>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(packet);
      return true;
    } catch {
      return false;
    }
  }

  isConnected(): boolean {
    return this.connected && Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  onStatusChange(cb: StatusHandler): () => void {
    this.statusListeners.add(cb);
    try {
      cb(this.isConnected());
    } catch {
      // Ignore
    }
    return () => {
      this.statusListeners.delete(cb);
    };
  }

  subscribe(topic: string, handler: MessageHandler): () => void {
    let set = this.listeners.get(topic);
    const isNew = !set;
    if (!set) {
      set = new Set();
      this.listeners.set(topic, set);
    }
    set.add(handler);

    if (isNew && this.isConnected()) {
      this.sendRaw(buildSubscribePacket(this.nextPacketId(), topic));
    }

    return () => {
      const current = this.listeners.get(topic);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.listeners.delete(topic);
        if (this.isConnected()) {
          this.sendRaw(buildUnsubscribePacket(this.nextPacketId(), topic));
        }
      }
    };
  }

  publish(topic: string, payload: string, retain = false): boolean {
    if (!this.isConnected()) return false;
    return this.sendRaw(buildPublishPacket(topic, payload, retain));
  }

  ensureConnected(): void {
    if (this.destroyed) return;
    if (this.isConnected()) {
      // Probe socket liveness right away after iOS lock/wake or tab switch
      this.sendPing();
      return;
    }
    if (this.ws && this.ws.readyState === WebSocket.CONNECTING) {
      return;
    }
    this.reconnectAttempt = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.openSocket();
  }

  destroy(): void {
    this.destroyed = true;
    this.clearTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(buildDisconnectPacket());
        }
      } catch {
        // Ignore
      }
      try {
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
    }
    this.listeners.clear();
    this.statusListeners.clear();
    this.emitStatus(false);
  }
}

// Parallel multi-broker MQTT mesh: publishes to every connected broker simultaneously and
// deduplicates incoming packets per handler so one flaky public broker can never break pairing.
export class MultiMqttSignalClient implements MqttSignalTransport {
  private readonly clients: MqttSignalClient[];
  private readonly statusListeners = new Set<StatusHandler>();
  private readonly statusUnsubs: Array<() => void> = [];
  private readonly dedupMaps = new WeakMap<MessageHandler, Map<string, number>>();
  private readonly retainedOutbox = new Map<string, string>();
  private lastAnyConnected = false;

  constructor(brokers: readonly string[] = DEFAULT_BROKERS) {
    this.clients = brokers.map((url) => new MqttSignalClient([url]));
    this.clients.forEach((client) => {
      const unsub = client.onStatusChange((connected) => {
        if (connected) {
          // Ensure every newly connected broker receives all latest retained presence packets
          this.retainedOutbox.forEach((payload, topic) => {
            client.publish(topic, payload, true);
          });
        }
        const anyConnected = this.isConnected();
        if (anyConnected !== this.lastAnyConnected) {
          this.lastAnyConnected = anyConnected;
          this.statusListeners.forEach((cb) => {
            try {
              cb(anyConnected);
            } catch {
              // Ignore listener errors
            }
          });
        }
      });
      this.statusUnsubs.push(unsub);
    });
  }

  private isDuplicate(handler: MessageHandler, topic: string, payload: string): boolean {
    const now = Date.now();
    let map = this.dedupMaps.get(handler);
    if (!map) {
      map = new Map();
      this.dedupMaps.set(handler, map);
    }
    if (map.size > DEDUP_MAX_ENTRIES) {
      map.forEach((ts, key) => {
        if (now - ts > DEDUP_TTL_MS) map!.delete(key);
      });
    }
    const key = `${topic}\0${payload}`;
    const prev = map.get(key);
    if (prev !== undefined && now - prev < DEDUP_TTL_MS) {
      return true;
    }
    map.set(key, now);
    return false;
  }

  isConnected(): boolean {
    return this.clients.some((c) => c.isConnected());
  }

  onStatusChange(cb: StatusHandler): () => void {
    this.statusListeners.add(cb);
    try {
      cb(this.isConnected());
    } catch {
      // Ignore
    }
    return () => {
      this.statusListeners.delete(cb);
    };
  }

  subscribe(topic: string, handler: MessageHandler): () => void {
    const wrapped: MessageHandler = (msgTopic, payload, retained) => {
      if (this.isDuplicate(handler, msgTopic, payload)) return;
      handler(msgTopic, payload, retained);
    };
    const unsubs = this.clients.map((c) => c.subscribe(topic, wrapped));
    return () => {
      unsubs.forEach((fn) => fn());
    };
  }

  publish(topic: string, payload: string, retain = false): boolean {
    if (retain) {
      this.retainedOutbox.set(topic, payload);
    }
    let anySent = false;
    for (const c of this.clients) {
      if (c.publish(topic, payload, retain)) {
        anySent = true;
      }
    }
    return anySent;
  }

  ensureConnected(): void {
    this.clients.forEach((c) => c.ensureConnected());
  }

  destroy(): void {
    this.statusUnsubs.forEach((fn) => fn());
    this.statusUnsubs.length = 0;
    this.clients.forEach((c) => c.destroy());
    this.statusListeners.clear();
    this.retainedOutbox.clear();
    this.lastAnyConnected = false;
  }
}

let sharedClient: MultiMqttSignalClient | null = null;

export function getSharedMqttSignal(): MultiMqttSignalClient | null {
  if (typeof window === 'undefined' || typeof WebSocket === 'undefined') return null;
  if (!sharedClient) {
    sharedClient = new MultiMqttSignalClient();
  }
  return sharedClient;
}

// --- End-to-end encrypted paired-device signaling helpers (AES-GCM-256) ---

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export interface PairChannelCrypto {
  topic: string;
  aesKey: CryptoKey;
}

const pairChannelCache = new Map<string, Promise<PairChannelCrypto | null>>();

export function getPairChannelCrypto(trustToken: string): Promise<PairChannelCrypto | null> {
  if (!trustToken || typeof crypto === 'undefined' || !crypto.subtle) {
    return Promise.resolve(null);
  }
  const existing = pairChannelCache.get(trustToken);
  if (existing) return existing;

  const task = (async () => {
    try {
      const topicDigest = await crypto.subtle.digest(
        'SHA-256',
        textEncoder.encode(`2cdrop-pair-topic-v1:${trustToken}`)
      );
      const topicHex = Array.from(new Uint8Array(topicDigest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
        .slice(0, 32);

      const keyDigest = await crypto.subtle.digest(
        'SHA-256',
        textEncoder.encode(`2cdrop-pair-key-v1:${trustToken}`)
      );
      const aesKey = await crypto.subtle.importKey(
        'raw',
        keyDigest,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );

      return { topic: `2cdrop/v1/p/${topicHex}`, aesKey };
    } catch {
      return null;
    }
  })();

  pairChannelCache.set(trustToken, task);
  return task;
}

export async function encryptSignalPayload(
  aesKey: CryptoKey,
  payload: unknown
): Promise<string | null> {
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = textEncoder.encode(JSON.stringify(payload));
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, plaintext);
    return `${bytesToBase64(iv)}.${bytesToBase64(new Uint8Array(ciphertext))}`;
  } catch {
    return null;
  }
}

export async function decryptSignalPayload<T>(
  aesKey: CryptoKey,
  encoded: string
): Promise<T | null> {
  try {
    const dot = encoded.indexOf('.');
    if (dot <= 0) return null;
    const iv = base64ToBytes(encoded.slice(0, dot));
    const ciphertext = base64ToBytes(encoded.slice(dot + 1));
    const ivCopy = new Uint8Array(iv.length);
    ivCopy.set(iv);
    const cipherCopy = new Uint8Array(ciphertext.length);
    cipherCopy.set(ciphertext);
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: ivCopy },
      aesKey,
      cipherCopy
    );
    const parsed = JSON.parse(textDecoder.decode(plaintext)) as T;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}
