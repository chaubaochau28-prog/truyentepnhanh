import Peer, { type DataConnection } from 'peerjs';
import type { DeviceType, IncomingPairRequest, LanPeer } from '../types/transfer';

// Match the exact proven STUN configuration used by usePeerTransfer.ts
const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun3.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

const LOBBY_PREFIX = 'TFNB-LAN-';
const SLOT_COUNT = 4; // Lower slot count reduces 0.peerjs.com signaling noise & rate limits
const HEARTBEAT_MS = 5000;
const CONNECT_TIMEOUT_MS = 7000; // Balanced: clears dead zombies quickly while letting iOS Safari gather ICE
const STALE_PEER_MS = 26000;

interface LobbyProfile {
  selfId: string;
  roomId: string;
  deviceId: string;
  transportId: string;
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
  openedAt: number;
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
  deviceId?: string;
  transportId?: string;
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

function parseWireMessage(raw: unknown): WireMessage | null {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as WireMessage) : null;
    } catch {
      return null;
    }
  }
  if (raw && typeof raw === 'object') {
    return raw as WireMessage;
  }
  return null;
}

function sendJsonRaw(conn: DataConnection, payload: WireMessage): boolean {
  if (!conn.open) return false;
  try {
    conn.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function peerDedupeKey(peer: LanPeer): string {
  return (peer.deviceId || peer.roomId).trim().toUpperCase();
}

/**
 * Fault-tolerant 4-slot PeerJS mesh for a single hashed Wi-Fi network.
 * Uses the proven raw JSON connection style from usePeerTransfer.ts, rotates empty-slot probes
 * gently so 0.peerjs.com never throttles, and broadcasts both canonical deviceId and live transportId
 * so remembered devices (PC <-> iPhone) auto-reconnect in <1s even across zombie fallback IDs.
 */
class SingleNetworkLobby {
  private readonly baseLobbyId: string;
  private readonly getProfile: () => LobbyProfile;
  private readonly onPeers: (lobbyId: string, peers: LanPeer[]) => void;
  private readonly onPairRequest: (req: IncomingPairRequest) => void;
  private readonly onState: (lobbyId: string, ready: boolean) => void;

  private peer: Peer | null = null;
  private myPeerId = '';
  private mySlotIndex: number | null = null;
  private links = new Map<string, ConnectedLink>(); // keyed by remote PeerJS ID
  private connectingSlots = new Set<string>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private followUpTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private isReady = false;
  private probeRound = 0;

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
    if (this.followUpTimer) {
      clearTimeout(this.followUpTimer);
      this.followUpTimer = null;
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
        this.peer.disconnect();
      } catch {
        // Ignore
      }
      try {
        this.peer.destroy();
      } catch {
        // Ignore
      }
      this.peer = null;
    }
    this.myPeerId = '';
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

    peer.on('open', (assignedId) => {
      if (this.destroyed || this.peer !== peer) return;
      this.myPeerId = assignedId || desiredId || '';
      this.mySlotIndex = useRandomId ? null : slotIndex;
      this.isReady = true;
      this.probeRound = 0;
      this.onState(this.baseLobbyId, true);

      // Probe immediately to lower slots + slot 0, then do one fast bidirectional follow-up
      this.probeSlots(false);
      this.followUpTimer = setTimeout(() => {
        if (this.destroyed || this.peer !== peer || !peer.open) return;
        this.broadcastAnnounce();
        this.probeSlots(true);
      }, 1500);

      this.heartbeatTimer = setInterval(() => {
        if (this.destroyed || this.peer !== peer) return;
        this.probeRound += 1;
        this.cleanupStaleLinks();
        this.broadcastAnnounce();
        // Gently probe missing slots so 0.peerjs.com does not throttle requests from the same Wi-Fi IP
        this.probeSlots(this.countDiscoveredPeers() === 0 || this.probeRound % 2 === 1);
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
      const errType = (err as { type?: string }).type;

      if (errType === 'unavailable-id' && !useRandomId) {
        this.claimNextSlot(slotIndex + 1);
        return;
      }

      if (errType === 'peer-unavailable') {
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

      if (errType === 'network' || errType === 'server-error' || errType === 'socket-error') {
        if (!this.isReady) {
          this.onState(this.baseLobbyId, false);
        }
      }
    });

    peer.on('disconnected', () => {
      if (this.destroyed || this.peer !== peer) return;
      if (!peer.destroyed) {
        try {
          peer.reconnect();
        } catch {
          // Ignore
        }
      }
    });
  }

  private countDiscoveredPeers(): number {
    let count = 0;
    this.links.forEach((link) => {
      if (link.conn.open && link.peerInfo) count += 1;
    });
    return count;
  }

  private probeSlots(includeHigherSlots: boolean): void {
    const peer = this.peer;
    if (!peer || !peer.open || this.destroyed) return;

    const myIndex = this.mySlotIndex;
    const candidates: number[] = [];

    for (let i = 0; i < SLOT_COUNT; i += 1) {
      if (myIndex !== null && i === myIndex) continue;
      if (!includeHigherSlots && myIndex !== null && i > myIndex) continue;
      const targetId = slotIdFor(this.baseLobbyId, i);
      if (targetId === this.myPeerId) continue;
      const existing = this.links.get(targetId);
      if ((existing && existing.conn.open) || this.connectingSlots.has(targetId)) continue;
      candidates.push(i);
    }

    // Dial lower slots first (highest probability of holding an existing device),
    // and cap higher-slot probes to at most 2 per tick to avoid signaling burst throttling
    const prioritized =
      candidates.length <= 3
        ? candidates
        : candidates.slice(0, 2).concat([candidates[(this.probeRound + 2) % candidates.length]]);

    for (const i of prioritized) {
      const targetId = slotIdFor(this.baseLobbyId, i);
      if (this.connectingSlots.has(targetId)) continue;

      this.connectingSlots.add(targetId);
      let conn: DataConnection;
      try {
        conn = peer.connect(targetId, {
          reliable: true,
          serialization: 'raw',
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
      }, CONNECT_TIMEOUT_MS);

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
    if (!remotePeerId || remotePeerId === this.myPeerId) {
      try {
        conn.close();
      } catch {
        // Ignore
      }
      return;
    }

    const now = Date.now();
    const existing = this.links.get(remotePeerId);
    if (existing && existing.conn !== conn) {
      const isGlareRace = existing.conn.open && Math.abs(now - existing.openedAt) < 4000;
      if (isGlareRace) {
        const preferOutbound = this.myPeerId > remotePeerId;
        const keepExisting = (existing.direction === 'out') === preferOutbound;
        if (keepExisting) {
          try {
            conn.close();
          } catch {
            // Ignore
          }
          return;
        }
      }
      if (existing.conn.open && !conn.open) {
        return;
      }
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
      openedAt: now,
      lastSeen: now,
    };
    this.links.set(remotePeerId, link);

    const onOpen = () => {
      if (this.destroyed || this.links.get(remotePeerId) !== link) return;
      link.openedAt = Date.now();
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
      if (this.destroyed) return;
      const msg = parseWireMessage(raw);
      if (!msg || typeof msg.type !== 'string') return;
      link.lastSeen = Date.now();

      if (msg.type === 'announce') {
        const roomId = sanitizeRoomId(msg.roomId);
        if (!roomId) return;
        const self = this.getProfile();
        const canonicalId = sanitizeRoomId(msg.deviceId) || roomId;
        const liveTransportId = sanitizeRoomId(msg.transportId) || roomId;
        if (canonicalId.toUpperCase() === self.deviceId.toUpperCase()) return;

        const id =
          typeof msg.id === 'string' && msg.id.length >= 6 ? msg.id.slice(0, 64) : remotePeerId;
        link.peerInfo = {
          id,
          roomId,
          deviceId: canonicalId,
          transportId: liveTransportId,
          deviceName: sanitizeName(msg.deviceName),
          deviceType: sanitizeType(msg.deviceType),
          isAvailable: msg.isAvailable !== false,
        };
        if (!link.repliedWithAnnounce && link.conn.open) {
          link.repliedWithAnnounce = true;
          this.sendAnnounceTo(link);
        }
        this.emitMergedPeers();
        this.broadcastRelayLists();
        return;
      }

      if (msg.type === 'relay:list' && Array.isArray(msg.peers)) {
        const self = this.getProfile();
        const selfKey = self.deviceId.toUpperCase();
        link.relayedPeers = msg.peers
          .map((p): LanPeer | null => {
            if (!p || typeof p !== 'object') return null;
            const roomId = sanitizeRoomId(p.roomId);
            if (!roomId) return null;
            const canonicalId = sanitizeRoomId(p.deviceId) || roomId;
            if (canonicalId.toUpperCase() === selfKey) return null;
            const liveTransportId = sanitizeRoomId(p.transportId) || roomId;
            return {
              id: typeof p.id === 'string' && p.id.length >= 6 ? p.id.slice(0, 64) : roomId,
              roomId,
              deviceId: canonicalId,
              transportId: liveTransportId,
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
          deviceId: sender?.deviceId || sanitizeRoomId(msg.deviceId),
          transportId: sender?.transportId || sanitizeRoomId(msg.transportId),
        };
        if (!payload.roomId) return;
        if (msg.targetId === self.selfId) {
          this.onPairRequest(payload);
          return;
        }
        this.links.forEach((other) => {
          if (other !== link && other.conn.open && other.peerInfo?.id === msg.targetId) {
            sendJsonRaw(other.conn, { type: 'pair:request', targetId: msg.targetId, ...payload });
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
    const self = this.getProfile();
    if (!self.roomId) return;
    sendJsonRaw(link.conn, {
      type: 'announce',
      id: self.selfId,
      roomId: self.roomId,
      deviceId: self.deviceId,
      transportId: self.transportId,
      deviceName: self.deviceName,
      deviceType: self.deviceType,
      isAvailable: self.isAvailable,
    });
  }

  private sendRelayListTo(targetLink: ConnectedLink): void {
    if (!targetLink.conn.open) return;
    const peers: LanPeer[] = [];
    const seen = new Set<string>();
    const targetKey = targetLink.peerInfo ? peerDedupeKey(targetLink.peerInfo) : '';
    const selfKey = this.getProfile().deviceId.toUpperCase();

    this.links.forEach((other) => {
      if (other === targetLink || !other.conn.open || !other.peerInfo) return;
      const k = peerDedupeKey(other.peerInfo);
      if (!k || k === targetKey || k === selfKey || seen.has(k)) return;
      seen.add(k);
      peers.push(other.peerInfo);
    });

    sendJsonRaw(targetLink.conn, { type: 'relay:list', peers });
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
      if (!link.conn.open && now - link.lastSeen > CONNECT_TIMEOUT_MS + 1000) {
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
    const selfKey = this.getProfile().deviceId.toUpperCase();
    const merged: LanPeer[] = [];
    const seen = new Set<string>();

    const add = (peer?: LanPeer) => {
      if (!peer) return;
      const k = peerDedupeKey(peer);
      if (!k || k === selfKey || seen.has(k)) return;
      seen.add(k);
      merged.push(peer);
    };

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
    const payload: WireMessage = {
      type: 'pair:request',
      targetId,
      fromId: self.selfId,
      fromName: self.deviceName,
      fromType: self.deviceType,
      roomId: self.roomId,
      deviceId: self.deviceId,
      transportId: self.transportId,
    };

    let sent = false;
    this.links.forEach((link) => {
      if (!link.conn.open) return;
      const matchesDirect = link.peerInfo?.id === targetId;
      const matchesRelayed = link.relayedPeers.some((p) => p.id === targetId);
      if (matchesDirect || matchesRelayed) {
        if (sendJsonRaw(link.conn, payload)) sent = true;
      }
    });
    return sent;
  }

  reconnect(): void {
    if (this.destroyed) return;
    if (this.peer && this.peer.open) {
      this.broadcastAnnounce();
      this.probeSlots(true);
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
 * Serverless PeerJS 4-slot bidirectional mesh Wi-Fi/LAN discovery manager.
 * Works across both static hosts (ais-pre, PWAs, GitHub Pages) and dev hosts (ais-dev).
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
    const selfKey = this.getProfile().deviceId.toUpperCase();
    const merged: LanPeer[] = [];
    const seen = new Set<string>();
    this.peersByLobby.forEach((list) => {
      for (const peer of list) {
        const k = peerDedupeKey(peer);
        if (!k || k === selfKey || seen.has(k)) continue;
        seen.add(k);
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
