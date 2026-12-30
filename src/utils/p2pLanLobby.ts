import Peer, { type DataConnection } from 'peerjs';
import type { DeviceType, IncomingPairRequest, LanPeer } from '../types/transfer';

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

const LOBBY_PREFIX = 'TFNB-LAN-';
const HEARTBEAT_MS = 18000;
const STALE_PEER_MS = 45000;
const MAX_RETRIES = 4;

interface LobbyProfile {
  selfId: string;
  roomId: string;
  deviceName: string;
  deviceType: DeviceType;
  isAvailable: boolean;
}

interface HubMemberRecord {
  peer: LanPeer;
  conn: DataConnection;
  lastSeen: number;
}

interface LobbyCallbacks {
  onPeersChange: (peers: LanPeer[]) => void;
  onPairRequest: (req: IncomingPairRequest) => void;
  onReady: () => void;
  onUnavailable: () => void;
}

interface WireMessage {
  type?: string;
  id?: string;
  roomId?: string;
  deviceName?: string;
  deviceType?: DeviceType;
  isAvailable?: boolean;
  peers?: LanPeer[];
  targetId?: string;
  fromId?: string;
  fromName?: string;
  fromType?: DeviceType;
}

function sanitizeRoomId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (cleaned.length < 4 || cleaned.length > 12) return '';
  return cleaned;
}

function sanitizeName(raw: unknown): string {
  if (typeof raw !== 'string') return 'Thiết bị nội bộ';
  return raw.trim().slice(0, 60) || 'Thiết bị nội bộ';
}

function sanitizeType(raw: unknown): DeviceType {
  return raw === 'mobile' || raw === 'tablet' || raw === 'desktop' ? raw : 'desktop';
}

class SingleNetworkLobby {
  private readonly lobbyId: string;
  private readonly getProfile: () => LobbyProfile;
  private readonly onPeers: (lobbyId: string, peers: LanPeer[]) => void;
  private readonly onPairRequest: (req: IncomingPairRequest) => void;
  private readonly onState: (lobbyId: string, ready: boolean) => void;

  private peer: Peer | null = null;
  private role: 'hub' | 'member' | 'none' = 'none';
  private hostConn: DataConnection | null = null;
  private members = new Map<string, HubMemberRecord>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retries = 0;
  private destroyed = false;

  constructor(
    lobbyId: string,
    getProfile: () => LobbyProfile,
    onPeers: (lobbyId: string, peers: LanPeer[]) => void,
    onPairRequest: (req: IncomingPairRequest) => void,
    onState: (lobbyId: string, ready: boolean) => void
  ) {
    this.lobbyId = lobbyId;
    this.getProfile = getProfile;
    this.onPeers = onPeers;
    this.onPairRequest = onPairRequest;
    this.onState = onState;
    this.tryBecomeHub();
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private disposePeer(): void {
    this.clearTimers();
    this.members.forEach((m) => {
      try {
        m.conn.close();
      } catch {
        // Ignore
      }
    });
    this.members.clear();
    if (this.hostConn) {
      try {
        this.hostConn.close();
      } catch {
        // Ignore
      }
      this.hostConn = null;
    }
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // Ignore
      }
      this.peer = null;
    }
    this.role = 'none';
  }

  private scheduleReelect(delayMs?: number): void {
    if (this.destroyed) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.retries >= MAX_RETRIES) {
      this.onState(this.lobbyId, false);
      return;
    }
    this.retries += 1;
    const wait = delayMs ?? 350 + Math.floor(Math.random() * 650) + this.retries * 400;
    this.retryTimer = setTimeout(() => {
      if (!this.destroyed) this.tryBecomeHub();
    }, wait);
  }

  private buildHubPeerList(excludeId: string, excludeRoomId: string): LanPeer[] {
    const out: LanPeer[] = [];
    const self = this.getProfile();
    if (self.selfId !== excludeId && self.roomId && self.roomId !== excludeRoomId) {
      out.push({
        id: self.selfId,
        roomId: self.roomId,
        deviceName: self.deviceName,
        deviceType: self.deviceType,
        isAvailable: self.isAvailable,
      });
    }
    const seenRooms = new Set<string>(out.map((p) => p.roomId));
    this.members.forEach((m) => {
      if (m.peer.id === excludeId) return;
      if (excludeRoomId && m.peer.roomId === excludeRoomId) return;
      if (seenRooms.has(m.peer.roomId)) return;
      seenRooms.add(m.peer.roomId);
      out.push(m.peer);
    });
    return out;
  }

  private broadcastPresenceFromHub(): void {
    if (this.role !== 'hub' || this.destroyed) return;
    const self = this.getProfile();
    this.onPeers(this.lobbyId, this.buildHubPeerList(self.selfId, self.roomId));

    this.members.forEach((member) => {
      if (!member.conn.open) return;
      try {
        member.conn.send({
          type: 'presence:list',
          peers: this.buildHubPeerList(member.peer.id, member.peer.roomId),
        });
      } catch {
        // Ignore write errors on closing channel
      }
    });
  }

  private tryBecomeHub(): void {
    if (this.destroyed) return;
    this.disposePeer();

    let peer: Peer;
    try {
      peer = new Peer(this.lobbyId, {
        debug: 0,
        config: { iceServers: ICE_SERVERS },
      });
    } catch {
      this.scheduleReelect(1200);
      return;
    }

    this.peer = peer;

    peer.on('open', () => {
      if (this.destroyed || this.peer !== peer) return;
      this.role = 'hub';
      this.retries = 0;
      this.onState(this.lobbyId, true);
      this.broadcastPresenceFromHub();

      this.heartbeatTimer = setInterval(() => {
        if (this.destroyed || this.role !== 'hub') return;
        const now = Date.now();
        let removed = false;
        this.members.forEach((m, key) => {
          if (!m.conn.open || now - m.lastSeen > STALE_PEER_MS) {
            try {
              m.conn.close();
            } catch {
              // Ignore
            }
            this.members.delete(key);
            removed = true;
          }
        });
        if (removed) this.broadcastPresenceFromHub();
      }, HEARTBEAT_MS);
    });

    peer.on('connection', (conn) => {
      if (this.destroyed || this.peer !== peer || this.role !== 'hub') {
        try {
          conn.close();
        } catch {
          // Ignore
        }
        return;
      }

      conn.on('data', (raw) => {
        if (!raw || typeof raw !== 'object') return;
        const msg = raw as WireMessage;

        if (msg.type === 'announce') {
          const roomId = sanitizeRoomId(msg.roomId);
          const id = typeof msg.id === 'string' && msg.id.length >= 6 ? msg.id.slice(0, 64) : conn.peer;
          if (!roomId) return;
          // Remove any stale record for the same roomId (e.g. tab reloaded)
          this.members.forEach((existing, key) => {
            if (key !== id && existing.peer.roomId === roomId) {
              this.members.delete(key);
            }
          });
          this.members.set(id, {
            conn,
            lastSeen: Date.now(),
            peer: {
              id,
              roomId,
              deviceName: sanitizeName(msg.deviceName),
              deviceType: sanitizeType(msg.deviceType),
              isAvailable: msg.isAvailable !== false,
            },
          });
          this.broadcastPresenceFromHub();
          return;
        }

        if (msg.type === 'pair:request' && typeof msg.targetId === 'string') {
          const self = this.getProfile();
          const senderEntry = Array.from(this.members.values()).find((m) => m.conn === conn);
          if (!senderEntry) return;

          const payload: IncomingPairRequest = {
            fromId: senderEntry.peer.id,
            fromName: senderEntry.peer.deviceName,
            fromType: senderEntry.peer.deviceType,
            roomId: senderEntry.peer.roomId,
          };

          if (msg.targetId === self.selfId) {
            this.onPairRequest(payload);
            return;
          }

          const target = this.members.get(msg.targetId);
          if (target && target.conn.open) {
            try {
              target.conn.send({ type: 'pair:request', ...payload });
            } catch {
              // Ignore
            }
          }
        }
      });

      const handleDisconnect = () => {
        let changed = false;
        this.members.forEach((m, key) => {
          if (m.conn === conn) {
            this.members.delete(key);
            changed = true;
          }
        });
        if (changed) this.broadcastPresenceFromHub();
      };

      conn.on('close', handleDisconnect);
      conn.on('error', handleDisconnect);
    });

    peer.on('error', (err) => {
      if (this.destroyed || this.peer !== peer) return;
      if (err.type === 'unavailable-id') {
        // Another device on the same Wi-Fi is already the lobby hub — join it!
        this.joinExistingHub();
        return;
      }
      if (err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error') {
        this.scheduleReelect();
      }
    });

    peer.on('disconnected', () => {
      if (this.destroyed || this.peer !== peer) return;
      try {
        peer.reconnect();
      } catch {
        this.scheduleReelect();
      }
    });
  }

  private joinExistingHub(): void {
    if (this.destroyed) return;
    this.disposePeer();

    let peer: Peer;
    try {
      peer = new Peer({
        debug: 0,
        config: { iceServers: ICE_SERVERS },
      });
    } catch {
      this.scheduleReelect(1200);
      return;
    }

    this.peer = peer;

    peer.on('open', () => {
      if (this.destroyed || this.peer !== peer) return;
      const conn = peer.connect(this.lobbyId, {
        reliable: true,
        serialization: 'json',
      });
      this.hostConn = conn;

      const openTimeout = setTimeout(() => {
        if (!conn.open && this.hostConn === conn && !this.destroyed) {
          this.scheduleReelect(400);
        }
      }, 6000);

      conn.on('open', () => {
        clearTimeout(openTimeout);
        if (this.destroyed || this.hostConn !== conn) return;
        this.role = 'member';
        this.retries = 0;
        this.onState(this.lobbyId, true);
        this.sendMemberAnnounce();

        this.heartbeatTimer = setInterval(() => {
          if (!this.destroyed && this.role === 'member') {
            this.sendMemberAnnounce();
          }
        }, HEARTBEAT_MS);
      });

      conn.on('data', (raw) => {
        if (!raw || typeof raw !== 'object') return;
        const msg = raw as WireMessage;

        if (msg.type === 'presence:list' && Array.isArray(msg.peers)) {
          const self = this.getProfile();
          const filtered = msg.peers.filter(
            (p) => p && typeof p.roomId === 'string' && p.roomId !== self.roomId
          );
          this.onPeers(this.lobbyId, filtered);
          return;
        }

        if (msg.type === 'pair:request' && typeof msg.roomId === 'string') {
          this.onPairRequest({
            fromId: String(msg.fromId || ''),
            fromName: sanitizeName(msg.fromName),
            fromType: sanitizeType(msg.fromType),
            roomId: sanitizeRoomId(msg.roomId),
          });
        }
      });

      const handleHubDrop = () => {
        clearTimeout(openTimeout);
        if (this.destroyed || this.hostConn !== conn) return;
        this.hostConn = null;
        this.onPeers(this.lobbyId, []);
        this.scheduleReelect();
      };

      conn.on('close', handleHubDrop);
      conn.on('error', handleHubDrop);
    });

    peer.on('error', (err) => {
      if (this.destroyed || this.peer !== peer) return;
      if (err.type === 'peer-unavailable') {
        // Hub just left before we connected — step up as the new hub!
        this.scheduleReelect(250 + Math.floor(Math.random() * 450));
        return;
      }
      if (err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error') {
        this.scheduleReelect();
      }
    });
  }

  private sendMemberAnnounce(): void {
    if (this.role !== 'member' || !this.hostConn?.open) return;
    const self = this.getProfile();
    if (!self.roomId) return;
    try {
      this.hostConn.send({
        type: 'announce',
        id: self.selfId,
        roomId: self.roomId,
        deviceName: self.deviceName,
        deviceType: self.deviceType,
        isAvailable: self.isAvailable,
      });
    } catch {
      // Ignore
    }
  }

  notifyProfileChange(): void {
    if (this.role === 'hub') {
      this.broadcastPresenceFromHub();
    } else if (this.role === 'member') {
      this.sendMemberAnnounce();
    }
  }

  sendPairRequest(targetId: string): boolean {
    if (this.role === 'hub') {
      const target = this.members.get(targetId);
      if (!target || !target.conn.open) return false;
      const self = this.getProfile();
      try {
        target.conn.send({
          type: 'pair:request',
          fromId: self.selfId,
          fromName: self.deviceName,
          fromType: self.deviceType,
          roomId: self.roomId,
        });
        return true;
      } catch {
        return false;
      }
    }

    if (this.role === 'member' && this.hostConn?.open) {
      try {
        this.hostConn.send({ type: 'pair:request', targetId });
        return true;
      } catch {
        return false;
      }
    }

    return false;
  }

  hasMember(targetId: string): boolean {
    if (this.role === 'hub') return this.members.has(targetId);
    return this.role === 'member' && Boolean(this.hostConn?.open);
  }

  reconnect(): void {
    if (this.destroyed) return;
    this.retries = 0;
    if (this.role === 'hub') {
      this.broadcastPresenceFromHub();
    } else if (this.role === 'member' && this.hostConn?.open) {
      this.sendMemberAnnounce();
    } else {
      this.tryBecomeHub();
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.disposePeer();
  }
}

/**
 * Serverless PeerJS-based Wi-Fi/LAN lobby manager.
 * Works identically on static hosts (ais-pre, GitHub Pages, Firebase Hosting, PWA) without server.ts.
 * Raw IP addresses are hashed client-side with SHA-256 before forming lobby IDs.
 */
export class P2pLanLobby {
  private readonly getProfile: () => LobbyProfile;
  private readonly callbacks: LobbyCallbacks;
  private lobbies = new Map<string, SingleNetworkLobby>();
  private peersByLobby = new Map<string, LanPeer[]>();
  private readyByLobby = new Map<string, boolean>();
  private destroyed = false;

  constructor(
    lobbyHashes: string[],
    getProfile: () => LobbyProfile,
    callbacks: LobbyCallbacks
  ) {
    this.getProfile = getProfile;
    this.callbacks = callbacks;

    const uniqueHashes = Array.from(new Set(lobbyHashes)).slice(0, 2);
    if (uniqueHashes.length === 0) {
      callbacks.onUnavailable();
      return;
    }

    for (const hash of uniqueHashes) {
      const lobbyId = `${LOBBY_PREFIX}${hash}`;
      this.readyByLobby.set(lobbyId, false);
      const lobby = new SingleNetworkLobby(
        lobbyId,
        this.getProfile,
        (id, peers) => this.handlePeers(id, peers),
        (req) => this.callbacks.onPairRequest(req),
        (id, ready) => this.handleState(id, ready)
      );
      this.lobbies.set(lobbyId, lobby);
    }
  }

  private handlePeers(lobbyId: string, peers: LanPeer[]): void {
    if (this.destroyed) return;
    this.peersByLobby.set(lobbyId, peers);
    const selfRoom = this.getProfile().roomId;
    const merged: LanPeer[] = [];
    const seen = new Set<string>();
    this.peersByLobby.forEach((list) => {
      for (const peer of list) {
        if (!peer.roomId || peer.roomId === selfRoom || seen.has(peer.roomId)) continue;
        seen.add(peer.roomId);
        merged.push(peer);
      }
    });
    this.callbacks.onPeersChange(merged);
  }

  private handleState(lobbyId: string, ready: boolean): void {
    if (this.destroyed) return;
    this.readyByLobby.set(lobbyId, ready);
    const anyReady = Array.from(this.readyByLobby.values()).some(Boolean);
    if (anyReady) {
      this.callbacks.onReady();
    } else if (this.readyByLobby.size > 0) {
      this.callbacks.onUnavailable();
    }
  }

  notifyProfileChange(): void {
    this.lobbies.forEach((lobby) => lobby.notifyProfileChange());
  }

  sendPairRequest(targetId: string): boolean {
    let sent = false;
    this.lobbies.forEach((lobby) => {
      if (lobby.hasMember(targetId)) {
        if (lobby.sendPairRequest(targetId)) sent = true;
      }
    });
    return sent;
  }

  refresh(): void {
    this.lobbies.forEach((lobby) => lobby.reconnect());
  }

  destroy(): void {
    this.destroyed = true;
    this.lobbies.forEach((lobby) => lobby.destroy());
    this.lobbies.clear();
    this.peersByLobby.clear();
    this.readyByLobby.clear();
  }
}
