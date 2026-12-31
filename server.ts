import express from 'express';
import http from 'http';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';
const MAX_TOTAL_PEERS = 2000;
const WS_HEARTBEAT_MS = 20000;
const HTTP_PEER_TTL_MS = 14000;
const EPHEMERAL_SALT = crypto.randomBytes(16).toString('hex');

type DeviceType = 'mobile' | 'tablet' | 'desktop';

interface PendingPairRequest {
  fromId: string;
  fromName: string;
  fromType: DeviceType;
  roomId: string;
  deviceId?: string;
  transportId?: string;
}

interface LanPeerRecord {
  id: string;
  roomId: string;
  deviceId: string;
  transportId: string;
  deviceName: string;
  deviceType: DeviceType;
  isAvailable: boolean;
  networkHashes: Set<string>;
  ws: WebSocket | null;
  isAlive: boolean;
  lastSeen: number;
  pendingRequests: PendingPairRequest[];
}

interface PublicLanPeer {
  id: string;
  roomId: string;
  deviceId?: string;
  transportId?: string;
  deviceName: string;
  deviceType: DeviceType;
  isAvailable: boolean;
}

function hashNetworkKey(rawKey: string): string {
  return crypto
    .createHash('sha256')
    .update(`${EPHEMERAL_SALT}:${rawKey}`)
    .digest('hex')
    .slice(0, 24);
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

function expandIpv6Prefix(rawIp: string): string | null {
  const clean = rawIp.split('%')[0].trim().toLowerCase();
  if (!clean || clean === '::1') return null;

  const halves = clean.split('::');
  if (halves.length > 2) return null;

  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
    const right = halves[1] ? halves[1].split(':').filter(Boolean) : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 0) return null;
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    groups = clean.split(':');
    // Accept already-truncated 4-hextet prefixes from normalized tokens
    if (groups.length === 4) {
      groups = [...groups, '0', '0', '0', '0'];
    }
  }

  if (groups.length !== 8) return null;
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;

  const first4 = groups.slice(0, 4).map((g) => g.padStart(4, '0'));
  // Reject link-local fe80::/10
  if (first4[0].startsWith('fe8') || first4[0].startsWith('fe9') || first4[0].startsWith('fea') || first4[0].startsWith('feb')) {
    return null;
  }
  return first4.join(':');
}

function normalizeNetworkToken(rawIp: string): string | null {
  let ip = rawIp.trim();
  if (!ip) return null;

  // Strip IPv4-mapped IPv6 prefix
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }

  // Loopback variants grouped together for local dev/testing
  if (ip === '::1' || ip === '127.0.0.1' || ip === 'localhost') {
    return 'loopback';
  }

  // Already a normalized token like "lan24:192.168.1" or "v4:113.161.10.20" or "v6:2001:0ee0:1234:5678"
  if (/^(v4|v6|lan24):[0-9a-fA-F.:]+$/.test(ip)) {
    const colonIdx = ip.indexOf(':');
    const prefix = ip.slice(0, colonIdx).toLowerCase();
    const rest = ip.slice(colonIdx + 1);
    if (prefix === 'v6') {
      const expanded = expandIpv6Prefix(rest);
      return expanded ? `v6:${expanded}` : null;
    }
    return `${prefix}:${rest.toLowerCase()}`;
  }

  // IPv6 address -> group by canonical /64 prefix (standard single home/office Wi-Fi subnet)
  if (ip.includes(':')) {
    const expanded = expandIpv6Prefix(ip);
    return expanded ? `v6:${expanded}` : null;
  }

  // IPv4 address
  const parts = ip.split('.');
  if (parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) {
    if (isPrivateIpv4(ip)) {
      return `lan24:${parts.slice(0, 3).join('.')}`;
    }
    return `v4:${ip}`;
  }

  return null;
}

function extractServerNetworkKeys(req: http.IncomingMessage): string[] {
  const keys = new Set<string>();
  const forwarded = req.headers['x-forwarded-for'];
  const candidates: string[] = [];

  if (typeof forwarded === 'string' && forwarded.length > 0) {
    candidates.push(...forwarded.split(','));
  } else if (Array.isArray(forwarded)) {
    for (const item of forwarded) {
      candidates.push(...item.split(','));
    }
  }
  if (req.socket.remoteAddress) {
    candidates.push(req.socket.remoteAddress);
  }

  // First non-private IP in X-Forwarded-For is the true client public IP; also keep loopback/private LAN when direct
  let foundPublic = false;
  for (const raw of candidates) {
    const token = normalizeNetworkToken(raw);
    if (!token) continue;
    if (token.startsWith('v4:') || token.startsWith('v6:')) {
      keys.add(token);
      foundPublic = true;
      break;
    }
  }

  if (!foundPublic) {
    for (const raw of candidates) {
      const token = normalizeNetworkToken(raw);
      if (token) {
        keys.add(token);
        break;
      }
    }
  }

  return Array.from(keys);
}

function sanitizeClientHints(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw.slice(0, 8)) {
    if (typeof entry !== 'string') continue;
    const token = normalizeNetworkToken(entry);
    // Only allow public IPv4/IPv6 srflx tokens from clients; never match strangers sharing 192.168.1.x
    if (token && (token.startsWith('v4:') || token.startsWith('v6:'))) {
      out.push(token);
    }
  }
  return out;
}

function sanitizeRoomId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (/^2cdrop-[A-Za-z0-9_-]{6,36}$/.test(trimmed)) return trimmed;
  const cleaned = trimmed.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (cleaned.length < 4 || cleaned.length > 12) return '';
  return cleaned;
}

function sanitizePeerId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim();
  if (/^[a-zA-Z0-9-]{8,64}$/.test(cleaned)) return cleaned;
  return '';
}

function sanitizeDeviceName(raw: unknown): string {
  if (typeof raw !== 'string') return 'Thiết bị nội bộ';
  const cleaned = raw.trim().slice(0, 60);
  return cleaned || 'Thiết bị nội bộ';
}

function sanitizeDeviceType(raw: unknown): DeviceType {
  if (raw === 'mobile' || raw === 'tablet' || raw === 'desktop') return raw;
  return 'desktop';
}

// Single unified peer registry shared by both WebSocket and HTTP REST fallback clients
const peersById = new Map<string, LanPeerRecord>();

function sharesAnyNetwork(a: LanPeerRecord, b: LanPeerRecord): boolean {
  for (const h of a.networkHashes) {
    if (b.networkHashes.has(h)) return true;
  }
  return false;
}

function getMatchingPeers(target: LanPeerRecord): PublicLanPeer[] {
  const result: PublicLanPeer[] = [];
  peersById.forEach((other) => {
    if (other.id === target.id) return;
    if (!other.roomId) return;
    if (sharesAnyNetwork(target, other)) {
      result.push({
        id: other.id,
        roomId: other.roomId,
        deviceId: other.deviceId || other.roomId,
        transportId: other.transportId || other.roomId,
        deviceName: other.deviceName,
        deviceType: other.deviceType,
        isAvailable: other.isAvailable,
      });
    }
  });
  return result;
}

function pushPresenceToWsPeer(peer: LanPeerRecord): void {
  if (!peer.ws || peer.ws.readyState !== WebSocket.OPEN) return;
  try {
    peer.ws.send(
      JSON.stringify({
        type: 'presence:list',
        selfId: peer.id,
        peers: getMatchingPeers(peer),
      })
    );
  } catch {
    // Ignore write error on closing socket
  }
}

function broadcastPresenceFor(changedHashes: Iterable<string>): void {
  const hashSet = new Set(changedHashes);
  if (hashSet.size === 0) return;
  peersById.forEach((peer) => {
    if (!peer.ws || peer.ws.readyState !== WebSocket.OPEN) return;
    for (const h of peer.networkHashes) {
      if (hashSet.has(h)) {
        pushPresenceToWsPeer(peer);
        break;
      }
    }
  });
}

function removePeerById(id: string): void {
  const existing = peersById.get(id);
  if (!existing) return;
  peersById.delete(id);
  broadcastPresenceFor(existing.networkHashes);
}

function buildNetworkHashSet(req: http.IncomingMessage, clientHints: unknown): Set<string> {
  const hashes = new Set<string>();
  for (const key of extractServerNetworkKeys(req)) {
    hashes.add(hashNetworkKey(key));
  }
  for (const key of sanitizeClientHints(clientHints)) {
    hashes.add(hashNetworkKey(key));
  }
  return hashes;
}

function deliverPairRequest(from: LanPeerRecord, target: LanPeerRecord): boolean {
  if (target.id === from.id) return false;
  if (!sharesAnyNetwork(from, target)) return false;

  const payload: PendingPairRequest = {
    fromId: from.id,
    fromName: from.deviceName,
    fromType: from.deviceType,
    roomId: from.roomId,
    deviceId: from.deviceId || from.roomId,
    transportId: from.transportId || from.roomId,
  };

  if (target.ws && target.ws.readyState === WebSocket.OPEN) {
    try {
      target.ws.send(JSON.stringify({ type: 'pair:request', ...payload }));
      return true;
    } catch {
      // Fallback to queued delivery
    }
  }

  // Queue for HTTP polling client
  if (target.pendingRequests.length < 5) {
    target.pendingRequests = target.pendingRequests.filter((r) => r.fromId !== from.id);
    target.pendingRequests.push(payload);
  }
  return true;
}

async function startServer() {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '16kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // HTTP REST fallback endpoints (works even when corporate/mobile proxies block WebSocket upgrades)
  app.post('/api/discovery/announce', (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const roomId = sanitizeRoomId(body.roomId);
    if (!roomId) {
      res.status(400).json({ error: 'Invalid roomId' });
      return;
    }

    const providedId = sanitizePeerId(body.peerId);
    let record = providedId ? peersById.get(providedId) : undefined;

    if (!record) {
      if (peersById.size >= MAX_TOTAL_PEERS) {
        res.status(503).json({ error: 'Discovery capacity reached' });
        return;
      }
      const canonicalId = sanitizeRoomId(body.deviceId) || roomId;
      const liveTransportId = sanitizeRoomId(body.transportId) || roomId;
      record = {
        id: providedId || crypto.randomUUID(),
        roomId,
        deviceId: canonicalId,
        transportId: liveTransportId,
        deviceName: sanitizeDeviceName(body.deviceName),
        deviceType: sanitizeDeviceType(body.deviceType),
        isAvailable: body.isAvailable !== false,
        networkHashes: buildNetworkHashSet(req, body.stunHints),
        ws: null,
        isAlive: true,
        lastSeen: Date.now(),
        pendingRequests: [],
      };
      peersById.set(record.id, record);
      broadcastPresenceFor(record.networkHashes);
    } else {
      const affected = new Set(record.networkHashes);
      const nextHashes = buildNetworkHashSet(req, body.stunHints);
      nextHashes.forEach((h) => affected.add(h));

      record.roomId = roomId;
      record.deviceId = sanitizeRoomId(body.deviceId) || roomId;
      record.transportId = sanitizeRoomId(body.transportId) || roomId;
      record.deviceName = sanitizeDeviceName(body.deviceName);
      record.deviceType = sanitizeDeviceType(body.deviceType);
      record.isAvailable = body.isAvailable !== false;
      record.networkHashes = nextHashes;
      record.lastSeen = Date.now();
      record.isAlive = true;
      broadcastPresenceFor(affected);
    }

    const requests = record.pendingRequests.splice(0, record.pendingRequests.length);
    res.json({
      selfId: record.id,
      peers: getMatchingPeers(record),
      requests,
    });
  });

  app.post('/api/discovery/pair-request', (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const fromId = sanitizePeerId(body.fromId);
    const targetId = sanitizePeerId(body.targetId);
    const from = peersById.get(fromId);
    const target = peersById.get(targetId);

    if (!from || !target) {
      res.status(404).json({ ok: false });
      return;
    }

    const ok = deliverPairRequest(from, target);
    res.json({ ok });
  });

  app.post('/api/discovery/leave', (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const peerId = sanitizePeerId(body.peerId);
    if (peerId) {
      removePeerById(peerId);
    }
    res.json({ ok: true });
  });

  const server = http.createServer(app);

  // WebSocket server for instant push discovery (noServer avoids aborting unrelated HTTP upgrades)
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      return;
    }
    if (pathname !== '/ws/discovery') {
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws, req) => {
    if (peersById.size >= MAX_TOTAL_PEERS) {
      ws.close(1013, 'Server busy');
      return;
    }

    const record: LanPeerRecord = {
      id: crypto.randomUUID(),
      roomId: '',
      deviceId: '',
      transportId: '',
      deviceName: 'Thiết bị nội bộ',
      deviceType: 'desktop',
      isAvailable: true,
      networkHashes: buildNetworkHashSet(req, []),
      ws,
      isAlive: true,
      lastSeen: Date.now(),
      pendingRequests: [],
    };

    peersById.set(record.id, record);

    ws.on('pong', () => {
      record.isAlive = true;
      record.lastSeen = Date.now();
    });

    ws.on('message', (rawData) => {
      record.isAlive = true;
      record.lastSeen = Date.now();
      let msg: Record<string, unknown> | null = null;
      try {
        msg = JSON.parse(rawData.toString()) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'announce') {
        const nextRoomId = sanitizeRoomId(msg.roomId);
        if (!nextRoomId) return;
        const affected = new Set(record.networkHashes);
        const nextHashes = buildNetworkHashSet(req, msg.stunHints);
        nextHashes.forEach((h) => affected.add(h));

        record.roomId = nextRoomId;
        record.deviceId = sanitizeRoomId(msg.deviceId) || nextRoomId;
        record.transportId = sanitizeRoomId(msg.transportId) || nextRoomId;
        record.deviceName = sanitizeDeviceName(msg.deviceName);
        record.deviceType = sanitizeDeviceType(msg.deviceType);
        record.isAvailable = msg.isAvailable !== false;
        record.networkHashes = nextHashes;

        pushPresenceToWsPeer(record);
        broadcastPresenceFor(affected);
        return;
      }

      if (msg.type === 'refresh') {
        pushPresenceToWsPeer(record);
        return;
      }

      if (msg.type === 'pair:request') {
        const targetId = sanitizePeerId(msg.targetId);
        const target = peersById.get(targetId);
        if (target) {
          deliverPairRequest(record, target);
        }
      }
    });

    ws.on('close', () => {
      removePeerById(record.id);
    });

    ws.on('error', () => {
      removePeerById(record.id);
    });

    try {
      ws.send(JSON.stringify({ type: 'welcome', selfId: record.id }));
    } catch {
      // Ignore
    }
  });

  // Periodic cleanup for both dropped WS sockets and expired HTTP polling peers
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    const toRemove: string[] = [];

    peersById.forEach((record) => {
      if (record.ws) {
        if (!record.isAlive) {
          try {
            record.ws.terminate();
          } catch {
            // Ignore
          }
          toRemove.push(record.id);
          return;
        }
        record.isAlive = false;
        try {
          record.ws.ping();
        } catch {
          toRemove.push(record.id);
        }
      } else if (now - record.lastSeen > HTTP_PEER_TTL_MS) {
        toRemove.push(record.id);
      }
    });

    for (const id of toRemove) {
      removePeerById(id);
    }
  }, WS_HEARTBEAT_MS);

  wss.on('close', () => {
    clearInterval(cleanupTimer);
  });

  if (IS_PROD) {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: {
          server,
          path: '/__vite_hmr',
        },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
