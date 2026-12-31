import Peer, { type DataConnection } from 'peerjs';
import type { DeviceType, IncomingPairRequest, LanPeer } from '../types/transfer';

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

const LOBBY_PREFIX = 'TFNB-LAN-';
const SLOT_COUNT = 4; // Redundant 4-slot DAG mesh eliminates dead-hub outages and simultaneous-open races
const HEARTBEAT_MS = 5000;
const STALE_PEER_MS = 25000;

interface LobbyProfile {
  selfId: string;
  roomId: string;
  deviceName: string;
  deviceType: DeviceType;
  isAvailable: boolean;
}

interface ConnectedLink {
  conn: DataConnection;
  direction: 'in' | 'out';
  slotPeerId?: string;
  peerInfo?: LanPeer;
  relayedPeers: LanPeer[];
  repliedWithAnnounce: boolean;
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
  const trimmed = raw.trim();
  if (/^2cdrop-[A-Za-z0-9_-]{6,36}$/.test(trimmed)) return trimmed;
  const cleaned = trimmed.toUpperCase().replace(/[^A-Z0-9]/g, '');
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

function slotIdFor(baseLobbyId: string, index: number): string {
  return `${baseLobbyId}-${index}`;
}

/**
 * Fault-tolerant 4-slot PeerJS mesh for a single hashed Wi-Fi network.
 * Each device claims the first available anchor slot (-0..-3) or a random Peer ID if full,
 * then connects to every other active slot so a single device refreshing/sleeping never breaks discovery.
 */
class SingleNetworkLobby {
  private readonly baseLobbyId: string;
  private readonly getProfile: () => LobbyProfile;
  private readonly onPeers: (lobbyId: string, peers: LanPeer[]) => void;
  private readonly onPairRequest: (req: IncomingPairRequest) => void;
  private readonly onState: (lobbyId: string, ready: boolean) => void;

  private peer: Peer | null = null;
  private mySlotIndex: number | null = null;
  private links = new Map<string, ConnectedLink>(); // keyed by remote PeerJS ID
  private connectingSlots = new Set<string>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private destroyed = false;
  private isReady = false;

  constructor(
    baseLobbyId: string,
    getProfile: () => LobbyProfile,
    onPeers: (lobbyId: string, peers: LanPeer[]) => void,
    onPairRequest: (req: IncomingPairRequest) => void,
    onState: (lobbyId: string, ready: boolean) => void
  ) {
    this.baseLobbyId = baseLobbyId;
    this.getProfile = getProfile;
    this.onPeers = onPeers;
    this.onPairRequest = onPairRequest;
    this.onState = onState;
    this.claimNextSlot(0);
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private disposePeer(): void {
    this.clearTimers();
    this.links.forEach((link) => {
      try {
        link.conn.close();
      } catch {
        // Ignore
      }
    });
    this.links.clear();
    this.connectingSlots.clear();
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // Ignore
      }
      this.peer = null;
    }
    this.mySlotIndex = null;
    this.isReady = false;
  }

  private claimNextSlot(slotIndex: number): void {
    if (this.destroyed) return;
    this.disposePeer();

    const useRandomId = slotIndex >= SLOT_COUNT;
    const desiredId = useRandomId ? undefined : slotIdFor(this.baseLobbyId, slotIndex);

    let peer: Peer;
    try {
      const peerOptions = {
        debug: 0 as const,
        config: {
          iceServers: ICE_SERVERS,
          iceCandidatePoolSize: 4,
        },
      };
      peer = desiredId ? new Peer(desiredId, peerOptions) : new Peer(peerOptions);
    } catch {
      this.onState(this.baseLobbyId, false);
      return;
    }

    this.peer = peer;

    peer.on('open', () => {
      if (this.destroyed || this.peer !== peer) return;
      this.mySlotIndex = useRandomId ? null : slotIndex;
      this.isReady = true;
      this.onState(this.baseLobbyId, true);

      // Connect immediately to all other anchor slots, then do one fast follow-up probe
      this.probeOtherSlots();
      setTimeout(() => {
        if (this.destroyed || this.peer !== peer || !peer.open) return;
        this.broadcastAnnounce();
        this.probeOtherSlots();
      }, 1800);

      this.heartbeatTimer = setInterval(() => {
        if (this.destroyed || this.peer !== peer) return;
        this.cleanupStaleLinks();
        this.broadcastAnnounce();
        this.probeOtherSlots();
      }, HEARTBEAT_MS);
    });

    peer.on('connection', (conn) => {
      if (this.destroyed || this.peer !== peer) {
        try {
          conn.close();
        } catch {
          // Ignore
        }
        return;
      }
      this.attachConnection(conn, 'in');
    });

    peer.on('error', (err) => {
      if (this.destroyed || this.peer !== peer) return;

      if (err.type === 'unavailable-id' && !useRandomId) {
        // Slot occupied (or temporarily held after refresh) -> immediately try next slot
        this.claimNextSlot(slotIndex + 1);
        return;
      }

      if (err.type === 'peer-unavailable') {
        // Clear both connectingSlots and links so the next heartbeat re-probes cleanly
        const msg = String(err.message || '');
        this.connectingSlots.forEach((slotPeerId) => {
          if (msg.includes(slotPeerId)) {
            this.connectingSlots.delete(slotPeerId);
            const pending = this.links.get(slotPeerId);
            if (pending && !pending.conn.open) {
              this.links.delete(slotPeerId);
            }
          }
        });
        return;
      }

      if (err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error') {
        if (!this.isReady) {
          this.onState(this.baseLobbyId, false);
        }
      }
    });

    peer.on('disconnected', () => {
      if (this.destroyed || this.peer !== peer) return;
      try {
        peer.reconnect();
      } catch {
        // Ignore
      }
    });
  }

  private probeOtherSlots(): void {
    const peer = this.peer;
    if (!peer || !peer.open || this.destroyed) return;

    // Deterministic DAG: each slot ONLY initiates to lower-index slots (random peers initiate to all slots).
    // This makes simultaneous-open duplicate connection deadlocks mathematically impossible.
    const maxTarget = this.mySlotIndex === null ? SLOT_COUNT : this.mySlotIndex;

    for (let i = 0; i < maxTarget; i += 1) {
      const targetId = slotIdFor(this.baseLobbyId, i);
      if (this.links.has(targetId) || this.connectingSlots.has(targetId)) continue;

      this.connectingSlots.add(targetId);
      let conn: DataConnection;
      try {
        conn = peer.connect(targetId, {
          reliable: true,
          serialization: 'json',
        });
      } catch {
        this.connectingSlots.delete(targetId);
        continue;
      }

      const timeout = setTimeout(() => {
        if (!conn.open && this.connectingSlots.has(targetId)) {
          this.connectingSlots.delete(targetId);
          const current = this.links.get(targetId);
          if (current && current.conn === conn) {
            this.links.delete(targetId);
          }
          try {
            conn.close();
          } catch {
            // Ignore
          }
        }
      }, 5000);

      conn.on('open', () => {
        clearTimeout(timeout);
        this.connectingSlots.delete(targetId);
      });
      conn.on('close', () => {
        clearTimeout(timeout);
        this.connectingSlots.delete(targetId);
      });
      conn.on('error', () => {
        clearTimeout(timeout);
        this.connectingSlots.delete(targetId);
      });

      this.attachConnection(conn, 'out', targetId);
    }
  }

  private attachConnection(conn: DataConnection, direction: 'in' | 'out', slotPeerId?: string): void {
    const remotePeerId = slotPeerId || conn.peer;

    const existing = this.links.get(remotePeerId);
    if (existing && existing.conn !== conn) {
      try {
        existing.conn.close();
      } catch {
        // Ignore
      }
    }

    const link: ConnectedLink = {
      conn,
      direction,
      slotPeerId,
      relayedPeers: [],
      repliedWithAnnounce: false,
      lastSeen: Date.now(),
    };
    this.links.set(remotePeerId, link);

    const onOpen = () => {
      if (this.destroyed || this.links.get(remotePeerId) !== link) return;
      link.lastSeen = Date.now();
      this.sendAnnounceTo(link);
      this.sendRelayListTo(link);
    };

    if (conn.open) {
      onOpen();
    } else {
      conn.on('open', onOpen);
    }

    conn.on('data', (raw) => {
      if (this.destroyed || !raw || typeof raw !== 'object') return;
      link.lastSeen = Date.now();
      const msg = raw as WireMessage;

      if (msg.type === 'announce') {
        const roomId = sanitizeRoomId(msg.roomId);
        if (!roomId) return;
        const self = this.getProfile();
        if (roomId === self.roomId) return;
        const id =
          typeof msg.id === 'string' && msg.id.length >= 6 ? msg.id.slice(0, 64) : remotePeerId;
        link.peerInfo = {
          id,
          roomId,
          deviceName: sanitizeName(msg.deviceName),
          deviceType: sanitizeType(msg.deviceType),
          isAvailable: msg.isAvailable !== false,
        };
        // Double-handshake guarantee: immediately reply with our own announce on first sight
        if (!link.repliedWithAnnounce && link.conn.open) {
          link.repliedWithAnnounce = true;
          this.sendAnnounceTo(link);
        }
        this.emitMergedPeers();
        // Forward updated peer list to other connected links (gossip relay for full-mesh visibility)
        this.broadcastRelayLists();
        return;
      }

      if (msg.type === 'relay:list' && Array.isArray(msg.peers)) {
        const self = this.getProfile();
        link.relayedPeers = msg.peers
          .map((p): LanPeer | null => {
            if (!p || typeof p !== 'object') return null;
            const roomId = sanitizeRoomId(p.roomId);
            if (!roomId || roomId === self.roomId) return null;
            return {
              id: typeof p.id === 'string' && p.id.length >= 6 ? p.id.slice(0, 64) : roomId,
              roomId,
              deviceName: sanitizeName(p.deviceName),
              deviceType: sanitizeType(p.deviceType),
              isAvailable: p.isAvailable !== false,
            };
          })
          .filter((p): p is LanPeer => p !== null);
        this.emitMergedPeers();
        return;
      }

      if (msg.type === 'pair:request' && typeof msg.targetId === 'string') {
        const self = this.getProfile();
        const sender = link.peerInfo;
        const payload: IncomingPairRequest = {
          fromId: sender?.id || String(msg.fromId || ''),
          fromName: sender?.deviceName || sanitizeName(msg.fromName),
          fromType: sender?.deviceType || sanitizeType(msg.fromType),
          roomId: sender?.roomId || sanitizeRoomId(msg.roomId),
        };
        if (!payload.roomId) return;
        if (msg.targetId === self.selfId) {
          this.onPairRequest(payload);
          return;
        }
        // Relay to target link if we hold it directly
        this.links.forEach((other) => {
          if (other !== link && other.conn.open && other.peerInfo?.id === msg.targetId) {
            try {
              other.conn.send({ type: 'pair:request', targetId: msg.targetId, ...payload });
            } catch {
              // Ignore
            }
          }
        });
      }
    });

    const handleDrop = () => {
      if (this.links.get(remotePeerId) === link) {
        this.links.delete(remotePeerId);
        this.emitMergedPeers();
        this.broadcastRelayLists();
      }
    };

    conn.on('close', handleDrop);
    conn.on('error', handleDrop);
  }

  private sendAnnounceTo(link: ConnectedLink): void {
    if (!link.conn.open) return;
    const self = this.getProfile();
    if (!self.roomId) return;
    try {
      link.conn.send({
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

  private sendRelayListTo(targetLink: ConnectedLink): void {
    if (!targetLink.conn.open) return;
    const peers: LanPeer[] = [];
    const seenRooms = new Set<string>();
    const targetRoom = targetLink.peerInfo?.roomId || '';
    const selfRoom = this.getProfile().roomId;

    this.links.forEach((other) => {
      if (other === targetLink || !other.conn.open || !other.peerInfo) return;
      const r = other.peerInfo.roomId;
      if (!r || r === targetRoom || r === selfRoom || seenRooms.has(r)) return;
      seenRooms.add(r);
      peers.push(other.peerInfo);
    });

    try {
      targetLink.conn.send({ type: 'relay:list', peers });
    } catch {
      // Ignore
    }
  }

  private broadcastAnnounce(): void {
    this.links.forEach((link) => {
      if (link.conn.open) this.sendAnnounceTo(link);
    });
  }

  private broadcastRelayLists(): void {
    this.links.forEach((link) => {
      if (link.conn.open) this.sendRelayListTo(link);
    });
  }

  private cleanupStaleLinks(): void {
    const now = Date.now();
    let changed = false;
    this.links.forEach((link, key) => {
      if (!link.conn.open && now - link.lastSeen > 8000) {
        this.links.delete(key);
        changed = true;
      } else if (now - link.lastSeen > STALE_PEER_MS) {
        try {
          link.conn.close();
        } catch {
          // Ignore
        }
        this.links.delete(key);
        changed = true;
      }
    });
    if (changed) {
      this.emitMergedPeers();
      this.broadcastRelayLists();
    }
  }

  private emitMergedPeers(): void {
    const selfRoom = this.getProfile().roomId;
    const merged: LanPeer[] = [];
    const seenRooms = new Set<string>();

    const add = (peer?: LanPeer) => {
      if (!peer || !peer.roomId || peer.roomId === selfRoom || seenRooms.has(peer.roomId)) return;
      seenRooms.add(peer.roomId);
      merged.push(peer);
    };

    // Direct peers take priority over relayed peers
    this.links.forEach((link) => add(link.peerInfo));
    this.links.forEach((link) => {
      for (const rp of link.relayedPeers) add(rp);
    });

    this.onPeers(this.baseLobbyId, merged);
  }

  notifyProfileChange(): void {
    this.broadcastAnnounce();
    this.emitMergedPeers();
  }

  hasTarget(targetId: string): boolean {
    let found = false;
    this.links.forEach((link) => {
      if (!link.conn.open) return;
      if (link.peerInfo?.id === targetId || link.relayedPeers.some((p) => p.id === targetId)) {
        found = true;
      }
    });
    return found;
  }

  sendPairRequest(targetId: string): boolean {
    const self = this.getProfile();
    const payload = {
      type: 'pair:request',
      targetId,
      fromId: self.selfId,
      fromName: self.deviceName,
      fromType: self.deviceType,
      roomId: self.roomId,
    };

    let sent = false;
    this.links.forEach((link) => {
      if (!link.conn.open) return;
      const matchesDirect = link.peerInfo?.id === targetId;
      const matchesRelayed = link.relayedPeers.some((p) => p.id === targetId);
      if (matchesDirect || matchesRelayed) {
        try {
          link.conn.send(payload);
          sent = true;
        } catch {
          // Ignore
        }
      }
    });
    return sent;
  }

  reconnect(): void {
    if (this.destroyed) return;
    if (this.peer && this.peer.open) {
      this.broadcastAnnounce();
      this.probeOtherSlots();
      this.broadcastRelayLists();
    } else if (this.peer && this.peer.disconnected) {
      try {
        this.peer.reconnect();
      } catch {
        this.claimNextSlot(0);
      }
    } else {
      this.claimNextSlot(0);
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.disposePeer();
  }
}

/**
 * Serverless PeerJS 4-slot mesh Wi-Fi/LAN discovery manager.
 * Works on static hosts (ais-pre, GitHub Pages, Firebase Hosting, PWA) without requiring server.ts.
 * Raw IP addresses are SHA-256 hashed client-side before forming lobby slot IDs.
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
      const baseLobbyId = `${LOBBY_PREFIX}${hash}`;
      this.readyByLobby.set(baseLobbyId, false);
      const lobby = new SingleNetworkLobby(
        baseLobbyId,
        this.getProfile,
        (id, peers) => this.handlePeers(id, peers),
        (req) => this.callbacks.onPairRequest(req),
        (id, ready) => this.handleState(id, ready)
      );
      this.lobbies.set(baseLobbyId, lobby);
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
      if (lobby.hasTarget(targetId) && lobby.sendPairRequest(targetId)) {
        sent = true;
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
