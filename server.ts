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
const MAX_PEERS_PER_NETWORK = 64;
const HEARTBEAT_INTERVAL_MS = 25000;

type DeviceType = 'mobile' | 'tablet' | 'desktop';

interface LanPeerRecord {
  id: string;
  networkKey: string;
  roomId: string;
  deviceName: string;
  deviceType: DeviceType;
  isAvailable: boolean;
  ws: WebSocket;
  isAlive: boolean;
}

interface PublicLanPeer {
  id: string;
  roomId: string;
  deviceName: string;
  deviceType: DeviceType;
  isAvailable: boolean;
}

function normalizeIpToNetworkKey(req: http.IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  let rawIp = '';
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    rawIp = forwarded.split(',')[0].trim();
  } else if (Array.isArray(forwarded) && forwarded.length > 0) {
    rawIp = forwarded[0].trim();
  } else {
    rawIp = req.socket.remoteAddress || 'unknown';
  }

  // Strip IPv4-mapped IPv6 prefix
  if (rawIp.startsWith('::ffff:')) {
    rawIp = rawIp.slice(7);
  }

  // Group localhost loopback variants together for local testing
  if (rawIp === '::1' || rawIp === '127.0.0.1' || rawIp === 'localhost') {
    return 'loopback';
  }

  // For IPv6 addresses, group by /64 prefix (same LAN subnet)
  if (rawIp.includes(':')) {
    const parts = rawIp.split(':');
    return `v6:${parts.slice(0, 4).join(':')}`;
  }

  // For IPv4, group exact public/NAT IP (devices behind the same Wi-Fi router share it)
  return `v4:${rawIp}`;
}

function sanitizeRoomId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (cleaned.length < 4 || cleaned.length > 12) return '';
  return cleaned;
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

const networks = new Map<string, Map<string, LanPeerRecord>>();

function getOrCreateNetwork(networkKey: string): Map<string, LanPeerRecord> {
  let group = networks.get(networkKey);
  if (!group) {
    group = new Map<string, LanPeerRecord>();
    networks.set(networkKey, group);
  }
  return group;
}

function broadcastNetworkList(networkKey: string): void {
  const group = networks.get(networkKey);
  if (!group) return;

  const allPeers: PublicLanPeer[] = [];
  group.forEach((peer) => {
    if (peer.roomId) {
      allPeers.push({
        id: peer.id,
        roomId: peer.roomId,
        deviceName: peer.deviceName,
        deviceType: peer.deviceType,
        isAvailable: peer.isAvailable,
      });
    }
  });

  group.forEach((recipient) => {
    if (recipient.ws.readyState !== WebSocket.OPEN) return;
    const others = allPeers.filter((p) => p.id !== recipient.id);
    try {
      recipient.ws.send(
        JSON.stringify({
          type: 'presence:list',
          selfId: recipient.id,
          peers: others,
        })
      );
    } catch {
      // Ignore send error on closing socket
    }
  });
}

function removePeer(record: LanPeerRecord): void {
  const group = networks.get(record.networkKey);
  if (!group) return;
  if (!group.has(record.id)) return;
  group.delete(record.id);
  if (group.size === 0) {
    networks.delete(record.networkKey);
  } else {
    broadcastNetworkList(record.networkKey);
  }
}

async function startServer() {
  const app = express();
  app.set('trust proxy', true);

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  const server = http.createServer(app);

  // WebSocket server for real-time same-Wi-Fi / LAN device discovery
  const wss = new WebSocketServer({ server, path: '/ws/discovery', maxPayload: 16 * 1024 });

  wss.on('connection', (ws, req) => {
    const networkKey = normalizeIpToNetworkKey(req);
    const group = getOrCreateNetwork(networkKey);

    if (group.size >= MAX_PEERS_PER_NETWORK) {
      ws.close(1013, 'Network peer limit reached');
      return;
    }

    const record: LanPeerRecord = {
      id: crypto.randomUUID(),
      networkKey,
      roomId: '',
      deviceName: 'Thiết bị nội bộ',
      deviceType: 'desktop',
      isAvailable: true,
      ws,
      isAlive: true,
    };

    group.set(record.id, record);

    ws.on('pong', () => {
      record.isAlive = true;
    });

    ws.on('message', (rawData) => {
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
        record.roomId = nextRoomId;
        record.deviceName = sanitizeDeviceName(msg.deviceName);
        record.deviceType = sanitizeDeviceType(msg.deviceType);
        record.isAvailable = msg.isAvailable !== false;
        broadcastNetworkList(networkKey);
        return;
      }

      if (msg.type === 'refresh') {
        broadcastNetworkList(networkKey);
        return;
      }

      if (msg.type === 'pair:request') {
        const targetId = typeof msg.targetId === 'string' ? msg.targetId : '';
        const target = group.get(targetId);
        if (!target || target.id === record.id || target.ws.readyState !== WebSocket.OPEN) {
          return;
        }
        try {
          target.ws.send(
            JSON.stringify({
              type: 'pair:request',
              fromId: record.id,
              fromName: record.deviceName,
              fromType: record.deviceType,
              roomId: record.roomId,
            })
          );
        } catch {
          // Ignore send error
        }
      }
    });

    ws.on('close', () => {
      removePeer(record);
    });

    ws.on('error', () => {
      removePeer(record);
    });

    // Send initial empty list with assigned selfId immediately
    try {
      ws.send(
        JSON.stringify({
          type: 'welcome',
          selfId: record.id,
        })
      );
    } catch {
      // Ignore
    }
  });

  // Periodic heartbeat to evict sleeping phones / dropped tabs
  const heartbeat = setInterval(() => {
    networks.forEach((group) => {
      group.forEach((record) => {
        if (!record.isAlive) {
          try {
            record.ws.terminate();
          } catch {
            // Ignore
          }
          removePeer(record);
          return;
        }
        record.isAlive = false;
        try {
          record.ws.ping();
        } catch {
          removePeer(record);
        }
      });
    });
  }, HEARTBEAT_INTERVAL_MS);

  wss.on('close', () => {
    clearInterval(heartbeat);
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
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
