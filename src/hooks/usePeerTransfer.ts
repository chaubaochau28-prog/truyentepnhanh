import { useCallback, useEffect, useRef, useState } from 'react';
import Peer, { type DataConnection } from 'peerjs';
import type {
  ActivityItem,
  CompletedTransferPayload,
  ConnectionState,
  ControlMessage,
  DeviceIdentity,
  FileTransferItem,
  IncomingFilePrompt,
  PairedDevice,
  PairingPinSession,
  PendingAuthPrompt,
  TextMessageItem,
} from '../types/transfer';
import {
  PEER_PREFIX,
  createTransferId,
  isIosDevice,
  isIosDeviceName,
  normalizeRoomId,
  triggerFileDownload,
} from '../utils/format';
import {
  PAIRING_PIN_TTL_MS,
  TAB_LOCK_CHANNEL_NAME,
  buildPairUrl,
  cleanPairParamsFromUrl,
  generatePairingPin,
  generateTrustToken,
  isEphemeralIosPair,
  loadOrCreateIdentity,
  loadPairedDevices,
  removePairedDevice,
  saveIdentity,
  upsertPairedDevice,
} from '../utils/pairingStore';
import {
  decryptSignalPayload,
  encryptSignalPayload,
  getPairChannelCrypto,
  getSharedMqttSignal,
} from '../utils/mqttSignal';
import {
  DirectDataConnection,
  createSessionNonce,
  waitForIceGathering,
} from '../utils/directWebRtc';

const CHUNK_SIZE = 128 * 1024; // 128 KB per WebRTC chunk
const HIGH_WATER_MARK = 1024 * 1024; // 1 MB buffer ceiling
const LOW_WATER_THRESHOLD = 256 * 1024; // 256 KB resume threshold
const HEADER_ID_BYTES = 36; // Fixed ASCII UUID length
const HEADER_TOTAL_BYTES = HEADER_ID_BYTES + 4; // + 4-byte uint32 chunkIndex
const UI_UPDATE_INTERVAL_MS = 100;

const HEARTBEAT_INTERVAL_MS = 15000;
const HEARTBEAT_TIMEOUT_MS = 5000;
const WAKE_PING_TIMEOUT_MS = 3500;
const BACKOFF_DELAYS_MS = [1200, 2500, 5000, 10000, 18000, 25000];
const MAX_ID_COLLISION_RETRIES = 1;
const ID_COLLISION_RETRY_DELAY_MS = 500;
const ZOMBIE_ID_RECLAIM_DELAY_MS = 45000;
const FALLBACK_SLOT_INDICES = [1, 2, 3] as const;
const PROBE_STAGGER_MS = 400;
const PROBE_TIMEOUT_MS = 8500;
const AUTH_HANDSHAKE_TIMEOUT_MS = 6000;
const AUTH_RETRY_DELAYS_MS = [700, 2200] as const;
const GLARE_WINDOW_MS = 12000;
const MAX_PROBE_CANDIDATES = 4;
const MQTT_PRESENCE_MAX_AGE_MS = 10 * 60 * 1000;
const MQTT_RENDEZVOUS_POLL_MS = 12000;
const DIRECT_OFFER_FALLBACK_DELAY_MS = 1800;
const DIRECT_NEGOTIATION_TIMEOUT_MS = 14000;

interface PairSignalPacket {
  type: 'online' | 'bye' | 'ping' | 'offer' | 'answer' | 'ice';
  sessionId: string;
  deviceId: string;
  transportId?: string;
  deviceName?: string;
  deviceType?: 'desktop' | 'mobile';
  offerId?: string;
  sdp?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
  ts: number;
}

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun3.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

function getDeterministicSlotId(baseId: string, slotIndex: number): string {
  return slotIndex === 0 ? baseId : `${baseId}-${slotIndex}`;
}

function getDeterministicTransportIds(baseId: string): string[] {
  return [baseId, ...FALLBACK_SLOT_INDICES.map((idx) => getDeterministicSlotId(baseId, idx))];
}

function createFallbackTransportId(baseId: string): string {
  const bytes = new Uint8Array(4);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 4; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  const suffix = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 6);
  return `${baseId}-s${suffix}`;
}

interface QueuedSend {
  id: string;
  targetPeerId?: string;
  file: File;
  isZip: boolean;
  fileCount: number;
}

interface IncomingBuffer {
  id: string;
  peerId: string;
  senderName: string;
  name: string;
  size: number;
  mimeType: string;
  isZip: boolean;
  fileCount: number;
  totalChunks: number;
  chunks: ArrayBuffer[];
  receivedChunks: number;
  bytesReceived: number;
  startedAt: number;
  lastSampleTime: number;
  lastSampleBytes: number;
  smoothedSpeed: number;
  lastUiUpdate: number;
  autoAccept: boolean;
  awaitingConsent: boolean;
  completedData?: { blobUrl: string; avgSpeed: number };
}

interface PeerSlot {
  conn: DataConnection;
  remoteId: string;
  deviceName: string;
  deviceType: 'desktop' | 'mobile';
  purpose: 'auth' | 'pair';
  authenticated: boolean;
  initiatedByMe: boolean;
  openedAt: number;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  pongTimer: ReturnType<typeof setTimeout> | null;
  authRetryTimers: ReturnType<typeof setTimeout>[];
  awaitingPong: boolean;
  cancelledProbe?: boolean;
  pairPin?: string;
}

interface ProbeGroup {
  timers: ReturnType<typeof setTimeout>[];
  pendingTimers: number;
  conns: Map<string, { conn: DataConnection; slot: PeerSlot | null; timeout: ReturnType<typeof setTimeout> }>;
}

interface DialOptions {
  resetBackoff?: boolean;
  forceRestart?: boolean;
  extraHintId?: string;
}

interface PendingAuthInternal extends PendingAuthPrompt {
  slotKey: string;
}

interface UsePeerTransferOptions {
  autoDownload: boolean;
  onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
  onTransferCompleted?: (payload: CompletedTransferPayload) => void;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encodeChunkPacket(transferId: string, chunkIndex: number, payload: ArrayBuffer): ArrayBuffer {
  const packet = new Uint8Array(HEADER_TOTAL_BYTES + payload.byteLength);
  const idBytes = textEncoder.encode(transferId);
  packet.set(idBytes.subarray(0, HEADER_ID_BYTES), 0);
  const view = new DataView(packet.buffer);
  view.setUint32(HEADER_ID_BYTES, chunkIndex, false);
  packet.set(new Uint8Array(payload), HEADER_TOTAL_BYTES);
  return packet.buffer;
}

function decodeChunkPacket(buffer: ArrayBuffer): {
  id: string;
  chunkIndex: number;
  payload: ArrayBuffer;
} | null {
  if (buffer.byteLength < HEADER_TOTAL_BYTES) return null;
  const view = new DataView(buffer);
  const id = textDecoder.decode(new Uint8Array(buffer, 0, HEADER_ID_BYTES));
  const chunkIndex = view.getUint32(HEADER_ID_BYTES, false);
  const payload = buffer.slice(HEADER_TOTAL_BYTES);
  return { id, chunkIndex, payload };
}

function getUnderlyingDataChannel(conn: DataConnection | null): RTCDataChannel | null {
  if (!conn) return null;
  const dc = (conn as DataConnection & { dataChannel?: RTCDataChannel }).dataChannel;
  return dc ?? null;
}

function waitForBufferDrain(
  conn: DataConnection,
  isAborted: () => boolean
): Promise<void> {
  const dc = getUnderlyingDataChannel(conn);
  if (!dc || dc.readyState !== 'open' || dc.bufferedAmount <= HIGH_WATER_MARK) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (timer) clearInterval(timer);
      try {
        dc.removeEventListener('bufferedamountlow', onLow);
        dc.removeEventListener('close', onClose);
      } catch {
        // Ignore listener cleanup errors on closed channel
      }
      resolve();
    };

    const onLow = () => cleanup();
    const onClose = () => cleanup();

    try {
      dc.bufferedAmountLowThreshold = LOW_WATER_THRESHOLD;
      dc.addEventListener('bufferedamountlow', onLow);
      dc.addEventListener('close', onClose);
    } catch {
      // Fallback solely to polling if browser throws on threshold assignment
    }

    timer = setInterval(() => {
      if (isAborted() || dc.readyState !== 'open' || dc.bufferedAmount <= LOW_WATER_THRESHOLD) {
        cleanup();
      }
    }, 25);
  });
}

function normalizeDialTarget(rawTarget: string): string {
  const trimmed = rawTarget.trim();
  if (trimmed.startsWith('2cdrop-') || trimmed.startsWith(PEER_PREFIX)) {
    return trimmed;
  }
  const normalized = normalizeRoomId(trimmed);
  if (normalized.length >= 4 && normalized.length <= 12) {
    return `${PEER_PREFIX}${normalized}`;
  }
  return trimmed;
}

export function usePeerTransfer({
  autoDownload,
  onNotify,
  onTransferCompleted,
}: UsePeerTransferOptions) {
  const [identity, setIdentity] = useState<DeviceIdentity>(() => loadOrCreateIdentity());
  const [pairedDevices, setPairedDevices] = useState<PairedDevice[]>(() => loadPairedDevices());
  const [onlinePeerIds, setOnlinePeerIds] = useState<string[]>([]);
  const [connectingPeerIds, setConnectingPeerIds] = useState<string[]>([]);
  const [activePeerId, setActivePeerId] = useState<string | null>(null);
  const [pairingSession, setPairingSession] = useState<PairingPinSession | null>(null);
  const [pendingAuthPrompt, setPendingAuthPrompt] = useState<PendingAuthInternal | null>(null);
  const [incomingFilePrompts, setIncomingFilePrompts] = useState<IncomingFilePrompt[]>([]);
  const [duplicateTabWarning, setDuplicateTabWarning] = useState<boolean>(false);

  const [connectionState, setConnectionState] = useState<ConnectionState>('initializing');
  const [remoteDeviceName, setRemoteDeviceName] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [activities, setActivities] = useState<ActivityItem[]>([]);
  const [isSending, setIsSending] = useState<boolean>(false);

  const peerRef = useRef<Peer | null>(null);
  const peerSlotsRef = useRef<Map<string, PeerSlot>>(new Map());
  const pendingAuthSlotsRef = useRef<Map<string, PeerSlot>>(new Map());
  const activePeerIdRef = useRef<string | null>(null);
  const identityRef = useRef<DeviceIdentity>(identity);
  const pairedDevicesRef = useRef<PairedDevice[]>(pairedDevices);
  const pairingSessionRef = useRef<PairingPinSession | null>(pairingSession);
  const autoDownloadRef = useRef(autoDownload);
  const onNotifyRef = useRef(onNotify);
  const onTransferCompletedRef = useRef(onTransferCompleted);
  const remoteDeviceNameRef = useRef<string | null>(null);
  const sendQueueRef = useRef<QueuedSend[]>([]);
  const processingQueueRef = useRef(false);
  const cancelledIdsRef = useRef<Set<string>>(new Set());
  const incomingRef = useRef<Map<string, IncomingBuffer>>(new Map());
  const blobUrlsRef = useRef<string[]>([]);
  const backoffAttemptsRef = useRef<Map<string, number>>(new Map());
  const reconnectTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const connectingSetRef = useRef<Set<string>>(new Set());
  const [dialPeerId, setDialPeerId] = useState<string>(() => identity.deviceId);
  const idCollisionRetriesRef = useRef(0);
  const fallbackSlotIndexRef = useRef(0);
  const idRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reclaimTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const usingFallbackTransportRef = useRef(false);
  const transportPeerIdRef = useRef<string>(identity.deviceId);
  const liveTransportIdsRef = useRef<Map<string, string>>(new Map());
  const probeMapRef = useRef<Map<string, ProbeGroup>>(new Map());
  const otherTabAliveRef = useRef(false);
  const pairPinExpiryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingUrlPairRef = useRef<{ pairId: string; pin: string; transportId?: string } | null>(null);
  const pendingUrlRoomRef = useRef<string | null>(null);
  const manualDisconnectRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    identityRef.current = identity;
  }, [identity]);

  useEffect(() => {
    pairedDevicesRef.current = pairedDevices;
  }, [pairedDevices]);

  useEffect(() => {
    pairingSessionRef.current = pairingSession;
  }, [pairingSession]);

  useEffect(() => {
    autoDownloadRef.current = autoDownload;
  }, [autoDownload]);

  useEffect(() => {
    onNotifyRef.current = onNotify;
  }, [onNotify]);

  useEffect(() => {
    onTransferCompletedRef.current = onTransferCompleted;
  }, [onTransferCompleted]);

  useEffect(() => {
    activePeerIdRef.current = activePeerId;
  }, [activePeerId]);

  useEffect(() => {
    remoteDeviceNameRef.current = remoteDeviceName;
  }, [remoteDeviceName]);

  // Tab lock warning via BroadcastChannel('2cdrop_tab_lock')
  // Uses explicit TAB_PING / TAB_EXISTS / TAB_BYE + pagehide cleanup so iOS Safari bfcache
  // or normal page reloads never trigger false "mở trùng 2 tab" warnings.
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const tabId = createTransferId();
    let channel: BroadcastChannel | null = null;
    try {
      channel = new BroadcastChannel(TAB_LOCK_CHANNEL_NAME);
    } catch {
      return;
    }
    let closed = false;

    const attachHandlers = (ch: BroadcastChannel) => {
      ch.onmessage = (event) => {
        if (closed) return;
        const data = event.data as { type?: string; tabId?: string } | null;
        if (!data || data.tabId === tabId) return;
        if (data.type === 'TAB_PING') {
          try {
            ch.postMessage({ type: 'TAB_EXISTS', tabId });
          } catch {
            // Ignore
          }
          otherTabAliveRef.current = true;
          setDuplicateTabWarning(true);
        } else if (data.type === 'TAB_EXISTS') {
          otherTabAliveRef.current = true;
          setDuplicateTabWarning(true);
        } else if (data.type === 'TAB_BYE') {
          otherTabAliveRef.current = false;
          setDuplicateTabWarning(false);
        }
      };
    };

    attachHandlers(channel);
    try {
      channel.postMessage({ type: 'TAB_PING', tabId });
    } catch {
      // Ignore
    }

    const announceBye = () => {
      if (closed || !channel) return;
      try {
        channel.postMessage({ type: 'TAB_BYE', tabId });
      } catch {
        // Ignore
      }
      closed = true;
      try {
        channel.close();
      } catch {
        // Ignore
      }
      channel = null;
    };

    const handlePageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      closed = false;
      otherTabAliveRef.current = false;
      setDuplicateTabWarning(false);
      try {
        channel = new BroadcastChannel(TAB_LOCK_CHANNEL_NAME);
        attachHandlers(channel);
        channel.postMessage({ type: 'TAB_PING', tabId });
      } catch {
        channel = null;
      }
    };

    window.addEventListener('pagehide', announceBye);
    window.addEventListener('beforeunload', announceBye);
    window.addEventListener('pageshow', handlePageShow);

    return () => {
      window.removeEventListener('pagehide', announceBye);
      window.removeEventListener('beforeunload', announceBye);
      window.removeEventListener('pageshow', handlePageShow);
      announceBye();
    };
  }, []);

  const syncOnlineState = useCallback(() => {
    const onlineIds: string[] = [];
    peerSlotsRef.current.forEach((slot, id) => {
      if (slot.authenticated && slot.conn.open) {
        onlineIds.push(id);
      }
    });
    setOnlinePeerIds(onlineIds);
    setConnectingPeerIds(Array.from(connectingSetRef.current));

    const currentActive = activePeerIdRef.current;
    if (currentActive && onlineIds.includes(currentActive)) {
      const activeSlot = peerSlotsRef.current.get(currentActive);
      setConnectionState('connected');
      setRemoteDeviceName(activeSlot?.deviceName || 'Thiết bị kết nối');
    } else if (onlineIds.length > 0) {
      const nextId = onlineIds[0];
      const nextSlot = peerSlotsRef.current.get(nextId);
      activePeerIdRef.current = nextId;
      setActivePeerId(nextId);
      setConnectionState('connected');
      setRemoteDeviceName(nextSlot?.deviceName || 'Thiết bị kết nối');
    } else {
      activePeerIdRef.current = null;
      setActivePeerId(null);
      setRemoteDeviceName(null);
      if (peerRef.current && peerRef.current.open) {
        setConnectionState(connectingSetRef.current.size > 0 ? 'connecting' : 'waiting');
      }
    }
  }, []);

  const stopSlotTimers = useCallback((slot: PeerSlot) => {
    if (slot.heartbeatTimer) {
      clearInterval(slot.heartbeatTimer);
      slot.heartbeatTimer = null;
    }
    if (slot.pongTimer) {
      clearTimeout(slot.pongTimer);
      slot.pongTimer = null;
    }
    if (slot.authRetryTimers.length > 0) {
      slot.authRetryTimers.forEach((t) => clearTimeout(t));
      slot.authRetryTimers = [];
    }
    slot.awaitingPong = false;
  }, []);

  const cancelProbesForPeer = useCallback(
    (peerId: string, keepConn?: DataConnection) => {
      const group = probeMapRef.current.get(peerId);
      if (!group) return;
      group.timers.forEach((t) => clearTimeout(t));
      group.timers = [];
      group.pendingTimers = 0;
      group.conns.forEach(({ conn, slot, timeout }) => {
        clearTimeout(timeout);
        if (keepConn && conn === keepConn) return;
        if (slot) {
          slot.cancelledProbe = true;
          stopSlotTimers(slot);
        }
        try {
          conn.close();
        } catch {
          // Ignore
        }
      });
      group.conns.clear();
      probeMapRef.current.delete(peerId);
    },
    [stopSlotTimers]
  );

  const cancelAllProbes = useCallback(() => {
    const keys = Array.from(probeMapRef.current.keys());
    keys.forEach((peerId) => cancelProbesForPeer(peerId));
  }, [cancelProbesForPeer]);

  const clearReconnectTimer = useCallback((peerId: string) => {
    const existing = reconnectTimersRef.current.get(peerId);
    if (existing) {
      clearTimeout(existing);
      reconnectTimersRef.current.delete(peerId);
    }
  }, []);

  const clearAllReconnectTimers = useCallback(() => {
    reconnectTimersRef.current.forEach((timer) => clearTimeout(timer));
    reconnectTimersRef.current.clear();
  }, []);

  const sendControl = useCallback((conn: DataConnection | null, msg: ControlMessage) => {
    if (!conn || !conn.open) return false;
    try {
      conn.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }, []);

  const getConnectionForPeer = useCallback((peerId?: string | null): DataConnection | null => {
    const id = peerId || activePeerIdRef.current;
    if (!id) return null;
    const slot = peerSlotsRef.current.get(id);
    if (slot && slot.authenticated && slot.conn.open) {
      return slot.conn;
    }
    return null;
  }, []);

  const getActiveConnection = useCallback((): DataConnection | null => {
    return getConnectionForPeer(activePeerIdRef.current);
  }, [getConnectionForPeer]);

  const updateFileActivity = useCallback(
    (id: string, patch: Partial<FileTransferItem>) => {
      setActivities((prev) =>
        prev.map((item) => {
          if (item.kind === 'file' && item.id === id) {
            return { ...item, ...patch };
          }
          return item;
        })
      );
    },
    []
  );

  const prependActivity = useCallback((item: ActivityItem) => {
    setActivities((prev) => {
      if (prev.some((existing) => existing.id === item.id)) return prev;
      return [item, ...prev];
    });
  }, []);

  const persistPairedList = useCallback((entry: PairedDevice) => {
    setPairedDevices((prev) => {
      const updated = upsertPairedDevice(prev, entry);
      pairedDevicesRef.current = updated;
      return updated;
    });
  }, []);

  const evictIfEphemeralIosPeer = useCallback(
    (peerId: string, fallbackName?: string) => {
      const existing = pairedDevicesRef.current.find((d) => d.peerId === peerId);
      const isEphemeral =
        isIosDevice() ||
        (existing
          ? isEphemeralIosPair(existing)
          : isIosDeviceName(fallbackName));
      if (!isEphemeral || !existing) return;
      clearReconnectTimer(peerId);
      cancelProbesForPeer(peerId);
      connectingSetRef.current.delete(peerId);
      liveTransportIdsRef.current.delete(peerId);
      manualDisconnectRef.current.delete(peerId);
      setPairedDevices((prev) => {
        const next = removePairedDevice(prev, peerId);
        pairedDevicesRef.current = next;
        return next;
      });
    },
    [cancelProbesForPeer, clearReconnectTimer]
  );

  const clearPairingSession = useCallback(() => {
    if (pairPinExpiryTimerRef.current) {
      clearTimeout(pairPinExpiryTimerRef.current);
      pairPinExpiryTimerRef.current = null;
    }
    setPairingSession(null);
    pairingSessionRef.current = null;
  }, []);

  const startSlotHeartbeat = useCallback(
    (slot: PeerSlot) => {
      stopSlotTimers(slot);
      slot.heartbeatTimer = setInterval(() => {
        if (!mountedRef.current || !slot.conn.open || !slot.authenticated) {
          stopSlotTimers(slot);
          return;
        }
        slot.awaitingPong = true;
        sendControl(slot.conn, { type: 'PING' });
        if (slot.pongTimer) clearTimeout(slot.pongTimer);
        slot.pongTimer = setTimeout(() => {
          if (slot.awaitingPong) {
            stopSlotTimers(slot);
            try {
              slot.conn.close();
            } catch {
              // Ignore close error; onClose handles Offline transition & reconnect
            }
          }
        }, HEARTBEAT_TIMEOUT_MS);
      }, HEARTBEAT_INTERVAL_MS);
    },
    [sendControl, stopSlotTimers]
  );

  const scheduleReconnectRef = useRef<(peerId: string) => void>(() => {});
  const dialPairedPeerRef = useRef<(peerId: string, options?: DialOptions) => void>(() => {});
  const publishPairPresenceRef = useRef<
    (type: 'online' | 'who' | 'bye', targetDevice?: PairedDevice, retain?: boolean) => void
  >(() => {});
  const sendSyncByeRef = useRef<() => void>(() => {});
  const triggerDirectReconnectRef = useRef<(peerId: string) => void>(() => {});
  const setupSlotRef = useRef<
    (
      conn: DataConnection,
      remoteId: string,
      options: {
        initiatedByMe: boolean;
        purpose: 'auth' | 'pair';
        pairPin?: string;
        onProbeFinished?: (slot: PeerSlot) => void;
      }
    ) => PeerSlot
  >(null as unknown as (
    conn: DataConnection,
    remoteId: string,
    options: {
      initiatedByMe: boolean;
      purpose: 'auth' | 'pair';
      pairPin?: string;
      onProbeFinished?: (slot: PeerSlot) => void;
    }
  ) => PeerSlot);

  // Auto-reconnect is enabled strictly for non-iOS OS pairs. If either the local
  // device or the paired partner is iOS, require explicit manual connection just like first-time pairing.
  const shouldAutoReconnectPeer = useCallback((peerId: string): boolean => {
    if (isIosDevice()) return false;
    const paired = pairedDevicesRef.current.find((d) => d.peerId === peerId);
    if (!paired) return false;
    return !(paired.isIos === true || isIosDeviceName(paired.name));
  }, []);

  const markSlotAuthenticated = useCallback(
    (slot: PeerSlot, deviceName: string, deviceType: 'desktop' | 'mobile') => {
      if (slot.authRetryTimers.length > 0) {
        slot.authRetryTimers.forEach((t) => clearTimeout(t));
        slot.authRetryTimers = [];
      }
      slot.authenticated = true;
      slot.cancelledProbe = false;
      slot.deviceName = deviceName || slot.deviceName;
      slot.deviceType = deviceType;

      const isDirectSlot = Boolean((slot.conn as unknown as { isDirect?: boolean }).isDirect);
      const remoteTransportId = slot.conn.peer?.trim();
      if (!isDirectSlot && remoteTransportId && remoteTransportId.startsWith('2cdrop-')) {
        liveTransportIdsRef.current.set(slot.remoteId, remoteTransportId);
      }

      // Stop all sibling multi-slot probes for this peer immediately
      cancelProbesForPeer(slot.remoteId, slot.conn);
      connectingSetRef.current.delete(slot.remoteId);
      clearReconnectTimer(slot.remoteId);
      backoffAttemptsRef.current.set(slot.remoteId, 0);
      manualDisconnectRef.current.delete(slot.remoteId);

      // Deduplicate any previous open connection for the exact same remote peerId
      // with transport-aware glare tie-breaking so simultaneous Windows <-> iOS opens
      // never accidentally close both sides.
      const existing = peerSlotsRef.current.get(slot.remoteId);
      if (existing && existing !== slot) {
        const existingIsDirect = Boolean(
          (existing.conn as unknown as { isDirect?: boolean }).isDirect
        );
        const sameKind = existingIsDirect === isDirectSlot;
        const isGlareRace =
          existing.authenticated &&
          existing.conn.open &&
          Math.abs(slot.openedAt - existing.openedAt) < GLARE_WINDOW_MS;
        if (isGlareRace) {
          let keepExisting = false;
          if (!sameKind) {
            // Prefer the direct encrypted WebRTC channel over PeerJS fallback when both arrive
            keepExisting = existingIsDirect;
          } else if (existing.initiatedByMe === slot.initiatedByMe) {
            keepExisting = true;
          } else {
            const preferOutbound = identityRef.current.deviceId > slot.remoteId;
            keepExisting = existing.initiatedByMe === preferOutbound;
          }
          if (keepExisting) {
            slot.cancelledProbe = true;
            stopSlotTimers(slot);
            try {
              slot.conn.close();
            } catch {
              // Ignore
            }
            syncOnlineState();
            return;
          }
        }
        existing.cancelledProbe = true;
        stopSlotTimers(existing);
        try {
          existing.conn.close();
        } catch {
          // Ignore
        }
      }
      peerSlotsRef.current.set(slot.remoteId, slot);

      const dc = getUnderlyingDataChannel(slot.conn);
      if (dc) {
        try {
          dc.binaryType = 'arraybuffer';
          dc.bufferedAmountLowThreshold = LOW_WATER_THRESHOLD;
        } catch {
          // Ignore
        }
      }

      startSlotHeartbeat(slot);

      // Select as active transfer partner if none is currently active
      if (!activePeerIdRef.current || !peerSlotsRef.current.get(activePeerIdRef.current)?.conn.open) {
        activePeerIdRef.current = slot.remoteId;
        setActivePeerId(slot.remoteId);
      }
      syncOnlineState();
    },
    [cancelProbesForPeer, clearReconnectTimer, startSlotHeartbeat, stopSlotTimers, syncOnlineState]
  );

  const handleControlMessage = useCallback(
    (msg: ControlMessage, slot: PeerSlot) => {
      // Pairing handshake messages (allowed before authentication)
      if (msg.type === 'PAIR_REQ') {
        const session = pairingSessionRef.current;
        if (!session || Date.now() > session.expiresAt) {
          clearPairingSession();
          sendControl(slot.conn, {
            type: 'PAIR_REJECT',
            reason: 'Mã PIN ghép đôi đã hết hạn. Hãy bấm "Tạo mã QR để kết nối" để tạo mã khác.',
          });
          setTimeout(() => {
            try {
              slot.conn.close();
            } catch {
              // Ignore
            }
          }, 150);
          return;
        }

        if (msg.pin !== session.pin) {
          sendControl(slot.conn, {
            type: 'PAIR_REJECT',
            reason: 'Mã PIN ghép đôi không chính xác.',
          });
          setTimeout(() => {
            try {
              slot.conn.close();
            } catch {
              // Ignore
            }
          }, 150);
          return;
        }

        // Valid one-time PIN -> issue trustToken, persist both sides, wipe temporary PIN
        const trustToken = generateTrustToken();
        const remoteId = msg.deviceId || slot.remoteId;
        const remoteName = msg.deviceName || 'Thiết bị mới';
        const remoteType: 'desktop' | 'mobile' = msg.deviceType === 'mobile' ? 'mobile' : 'desktop';
        const remoteIsIos = msg.isIos === true || isIosDeviceName(remoteName);

        slot.remoteId = remoteId;
        slot.purpose = 'auth';

        persistPairedList({
          peerId: remoteId,
          name: remoteName,
          deviceType: remoteType,
          trustToken,
          autoAccept: true,
          lastConnected: Date.now(),
          source: 'qr',
          lastTransportId: slot.conn.peer || remoteId,
          ...(remoteIsIos ? { isIos: true } : {}),
        });

        clearPairingSession();

        sendControl(slot.conn, {
          type: 'PAIR_OK',
          trustToken,
          deviceId: identityRef.current.deviceId,
          deviceName: identityRef.current.deviceName,
          deviceType: identityRef.current.deviceType,
          isIos: Boolean(identityRef.current.isIos || isIosDevice()),
        });

        markSlotAuthenticated(slot, remoteName, remoteType);
        activePeerIdRef.current = remoteId;
        setActivePeerId(remoteId);
        syncOnlineState();
        onNotifyRef.current(`Đã ghép đôi thành công với ${remoteName}`, 'success');
        return;
      }

      if (msg.type === 'PAIR_OK') {
        const remoteId = msg.deviceId || slot.remoteId;
        const remoteName = msg.deviceName || 'Thiết bị đã ghép đôi';
        const remoteType: 'desktop' | 'mobile' = msg.deviceType === 'mobile' ? 'mobile' : 'desktop';
        const remoteIsIos = msg.isIos === true || isIosDeviceName(remoteName);

        slot.remoteId = remoteId;
        slot.purpose = 'auth';

        persistPairedList({
          peerId: remoteId,
          name: remoteName,
          deviceType: remoteType,
          trustToken: msg.trustToken,
          autoAccept: true,
          lastConnected: Date.now(),
          source: 'qr',
          lastTransportId: slot.conn.peer || remoteId,
          ...(remoteIsIos ? { isIos: true } : {}),
        });

        cleanPairParamsFromUrl();
        markSlotAuthenticated(slot, remoteName, remoteType);
        activePeerIdRef.current = remoteId;
        setActivePeerId(remoteId);
        syncOnlineState();
        onNotifyRef.current(`Đã ghép đôi thành công với ${remoteName}`, 'success');
        return;
      }

      if (msg.type === 'PAIR_REJECT') {
        cleanPairParamsFromUrl();
        setErrorMessage(msg.reason || 'Yêu cầu ghép đôi bị từ chối.');
        onNotifyRef.current(msg.reason || 'Yêu cầu ghép đôi bị từ chối.', 'error');
        try {
          slot.conn.close();
        } catch {
          // Ignore
        }
        return;
      }

      // Zero-Friction Auth handshake on every open DataChannel
      if (msg.type === 'AUTH_HELLO') {
        const incomingId = msg.deviceId || slot.remoteId;
        const incomingName = msg.deviceName || 'Thiết bị kết nối';
        const incomingType: 'desktop' | 'mobile' = msg.deviceType === 'mobile' ? 'mobile' : 'desktop';
        const incomingIsIos = msg.isIos === true || isIosDeviceName(incomingName);
        const remoteTransport = slot.conn.peer || incomingId;
        slot.remoteId = incomingId;
        slot.deviceName = incomingName;
        slot.deviceType = incomingType;

        const trusted = pairedDevicesRef.current.find((d) => d.peerId === incomingId);
        if (trusted && msg.trustToken && trusted.trustToken === msg.trustToken) {
          // Reply idempotently so retried AUTH_HELLO packets always complete the handshake
          sendControl(slot.conn, {
            type: 'AUTH_OK',
            deviceId: identityRef.current.deviceId,
            deviceName: identityRef.current.deviceName,
            deviceType: identityRef.current.deviceType,
            isIos: Boolean(identityRef.current.isIos || isIosDevice()),
          });
          const now = Date.now();
          const mergedIsIos = trusted.isIos === true || incomingIsIos;
          if (
            trusted.name !== (incomingName || trusted.name) ||
            trusted.deviceType !== incomingType ||
            trusted.lastTransportId !== remoteTransport ||
            Boolean(trusted.isIos) !== mergedIsIos ||
            now - trusted.lastConnected > 5000
          ) {
            persistPairedList({
              ...trusted,
              name: incomingName || trusted.name,
              deviceType: incomingType,
              lastConnected: now,
              lastTransportId: remoteTransport,
              ...(mergedIsIos ? { isIos: true } : {}),
            });
          }
          if (!slot.authenticated) {
            markSlotAuthenticated(slot, incomingName, incomingType);
          }
          return;
        }

        // If the user currently has their "Tạo mã QR để kết nối" screen open and the other
        // phone just scanned it (even via a legacy ?room= link), auto-accept immediately
        // with zero extra button click required on the scanned device.
        const activePairing = pairingSessionRef.current;
        if (activePairing && Date.now() <= activePairing.expiresAt) {
          const trustToken = generateTrustToken();
          slot.remoteId = incomingId;
          slot.purpose = 'auth';

          persistPairedList({
            peerId: incomingId,
            name: incomingName,
            deviceType: incomingType,
            trustToken,
            autoAccept: true,
            lastConnected: Date.now(),
            source: 'qr',
            lastTransportId: remoteTransport,
            ...(incomingIsIos ? { isIos: true } : {}),
          });

          clearPairingSession();

          sendControl(slot.conn, {
            type: 'AUTH_OK',
            deviceId: identityRef.current.deviceId,
            deviceName: identityRef.current.deviceName,
            deviceType: identityRef.current.deviceType,
            trustToken,
            source: 'qr',
            isIos: Boolean(identityRef.current.isIos || isIosDevice()),
          });
          markSlotAuthenticated(slot, incomingName, incomingType);
          activePeerIdRef.current = incomingId;
          setActivePeerId(incomingId);
          syncOnlineState();
          onNotifyRef.current(`Đã tự động chấp nhận ghép đôi với ${incomingName}`, 'success');
          return;
        }

        // Avoid stacking duplicate manual auth prompts when AUTH_HELLO retries on the same slot
        let alreadyPending = false;
        pendingAuthSlotsRef.current.forEach((pendingSlot) => {
          if (pendingSlot === slot) alreadyPending = true;
        });
        if (alreadyPending) return;

        // Token missing or mismatched -> hold unauthenticated until user confirms or blocks
        const slotKey = createTransferId();
        pendingAuthSlotsRef.current.set(slotKey, slot);
        setPendingAuthPrompt({
          slotKey,
          deviceId: incomingId,
          deviceName: incomingName,
          deviceType: incomingType,
          reason: trusted ? 'token_mismatch' : 'unknown',
        });
        return;
      }

      if (msg.type === 'AUTH_OK') {
        const remoteId = msg.deviceId || slot.remoteId;
        const remoteName = msg.deviceName || slot.deviceName || 'Thiết bị kết nối';
        const remoteType: 'desktop' | 'mobile' = msg.deviceType === 'mobile' ? 'mobile' : 'desktop';
        const remoteIsIos = msg.isIos === true || isIosDeviceName(remoteName);
        const remoteTransport = slot.conn.peer || remoteId;
        slot.remoteId = remoteId;

        const trusted = pairedDevicesRef.current.find((d) => d.peerId === remoteId);
        if (msg.trustToken) {
          // Newly approved Wi-Fi/LAN or manual pairing -> persist token on initiator side too
          const isNewPairing = !trusted || trusted.trustToken !== msg.trustToken;
          const mergedIsIos = trusted?.isIos === true || remoteIsIos;
          persistPairedList({
            peerId: remoteId,
            name: remoteName || trusted?.name || 'Thiết bị đã ghép đôi',
            deviceType: remoteType,
            trustToken: msg.trustToken,
            autoAccept: true,
            lastConnected: Date.now(),
            source: msg.source || trusted?.source || 'lan',
            lastTransportId: remoteTransport,
            ...(mergedIsIos ? { isIos: true } : {}),
          });
          if (isNewPairing) {
            const isEphemeral = isIosDevice() || mergedIsIos;
            onNotifyRef.current(
              isEphemeral
                ? `Đã kết nối với ${remoteName} (sẽ không lưu sau khi ngắt)`
                : `Đã kết nối & ghi nhớ thiết bị ${remoteName}`,
              'success'
            );
          }
        } else if (trusted) {
          const mergedIsIos = trusted.isIos === true || remoteIsIos;
          persistPairedList({
            ...trusted,
            name: remoteName || trusted.name,
            deviceType: remoteType,
            lastConnected: Date.now(),
            lastTransportId: remoteTransport,
            ...(mergedIsIos ? { isIos: true } : {}),
          });
        }
        markSlotAuthenticated(slot, remoteName, remoteType);
        return;
      }

      if (msg.type === 'AUTH_FAIL') {
        onNotifyRef.current(msg.reason || 'Xác thực kết nối bị từ chối.', 'error');
        try {
          slot.conn.close();
        } catch {
          // Ignore
        }
        return;
      }

      // Heartbeat PING / PONG (also handle legacy lowercase ping/pong)
      if (msg.type === 'PING' || msg.type === 'ping') {
        sendControl(slot.conn, { type: msg.type === 'PING' ? 'PONG' : 'pong' });
        return;
      }

      if (msg.type === 'PONG' || msg.type === 'pong') {
        slot.awaitingPong = false;
        if (slot.pongTimer) {
          clearTimeout(slot.pongTimer);
          slot.pongTimer = null;
        }
        return;
      }

      // Block file/text traffic over unauthenticated DataChannels
      if (!slot.authenticated) {
        return;
      }

      switch (msg.type) {
        case 'hello': {
          slot.deviceName = msg.deviceName || slot.deviceName;
          if (activePeerIdRef.current === slot.remoteId) {
            setRemoteDeviceName(slot.deviceName);
          }
          break;
        }
        case 'text': {
          const textItem: TextMessageItem = {
            kind: 'text',
            id: msg.id,
            direction: 'receive',
            content: msg.content,
            timestamp: msg.timestamp || Date.now(),
          };
          prependActivity(textItem);
          onNotifyRef.current('Đã nhận tin nhắn mới', 'info');
          break;
        }
        case 'file-start': {
          const now = Date.now();
          const trusted = pairedDevicesRef.current.find((d) => d.peerId === slot.remoteId);
          const senderName =
            trusted?.name || slot.deviceName || remoteDeviceNameRef.current || 'Thiết bị đối tác';
          const explicitlyDisabled = trusted?.autoAccept === false;
          const autoAccept = Boolean(trusted && trusted.autoAccept === true);
          const awaitingConsent = explicitlyDisabled;

          const buffer: IncomingBuffer = {
            id: msg.id,
            peerId: slot.remoteId,
            senderName,
            name: msg.name,
            size: msg.size,
            mimeType: msg.mimeType || 'application/octet-stream',
            isZip: msg.isZip,
            fileCount: msg.fileCount || 1,
            totalChunks: msg.totalChunks,
            chunks: msg.totalChunks > 0 ? new Array(msg.totalChunks) : [],
            receivedChunks: 0,
            bytesReceived: 0,
            startedAt: now,
            lastSampleTime: now,
            lastSampleBytes: 0,
            smoothedSpeed: 0,
            lastUiUpdate: 0,
            autoAccept,
            awaitingConsent,
          };
          incomingRef.current.set(msg.id, buffer);

          const fileItem: FileTransferItem = {
            kind: 'file',
            id: msg.id,
            direction: 'receive',
            name: msg.name,
            size: msg.size,
            mimeType: buffer.mimeType,
            isZip: msg.isZip,
            fileCount: msg.fileCount,
            status: awaitingConsent ? 'queued' : 'transferring',
            progress: msg.size === 0 ? 100 : 0,
            bytesTransferred: 0,
            speedBps: 0,
            etaSeconds: null,
            startedAt: now,
            errorMessage: awaitingConsent ? `Đang chờ xác nhận từ bạn (${senderName})` : undefined,
          };
          prependActivity(fileItem);

          if (awaitingConsent) {
            setIncomingFilePrompts((prev) => {
              if (prev.some((p) => p.id === msg.id)) return prev;
              return [
                ...prev,
                {
                  id: msg.id,
                  peerId: slot.remoteId,
                  senderName,
                  fileName: msg.name,
                  size: msg.size,
                  isZip: msg.isZip,
                  fileCount: msg.fileCount || 1,
                },
              ];
            });
          }
          break;
        }
        case 'file-end': {
          const buf = incomingRef.current.get(msg.id);
          if (!buf) return;

          if (cancelledIdsRef.current.has(msg.id)) {
            incomingRef.current.delete(msg.id);
            cancelledIdsRef.current.delete(msg.id);
            setIncomingFilePrompts((prev) => prev.filter((p) => p.id !== msg.id));
            return;
          }

          const blobParts = buf.chunks.filter(Boolean);
          const blob = new Blob(blobParts, { type: buf.mimeType });
          const blobUrl = URL.createObjectURL(blob);
          blobUrlsRef.current.push(blobUrl);

          const elapsedSec = Math.max(0.1, (Date.now() - buf.startedAt) / 1000);
          const avgSpeed = buf.size / elapsedSec;

          // If receiver explicitly disabled autoAccept for this device, hold until approved
          if (buf.awaitingConsent) {
            buf.completedData = { blobUrl, avgSpeed };
            updateFileActivity(buf.id, {
              status: 'queued',
              progress: 100,
              bytesTransferred: buf.size,
              speedBps: avgSpeed,
              etaSeconds: 0,
              errorMessage: `Chờ bạn chấp nhận từ ${buf.senderName}`,
            });
            return;
          }

          incomingRef.current.delete(msg.id);

          updateFileActivity(buf.id, {
            status: 'completed',
            progress: 100,
            bytesTransferred: buf.size,
            speedBps: avgSpeed,
            etaSeconds: 0,
            completedAt: Date.now(),
            blobUrl,
            errorMessage: undefined,
          });

          onNotifyRef.current(`Đã nhận ${buf.name} từ ${buf.senderName}`, 'success');

          onTransferCompletedRef.current?.({
            fileName: buf.name,
            direction: 'receive',
            size: buf.size,
            mimeType: buf.mimeType,
            isZip: buf.isZip,
            fileCount: buf.fileCount,
            roomId: identityRef.current.deviceId,
            peerDeviceName: buf.senderName,
          });

          if (buf.autoAccept || autoDownloadRef.current) {
            triggerFileDownload(blobUrl, buf.name);
          }
          break;
        }
        case 'file-cancel': {
          cancelledIdsRef.current.add(msg.id);
          const buf = incomingRef.current.get(msg.id);
          if (buf?.completedData?.blobUrl) {
            URL.revokeObjectURL(buf.completedData.blobUrl);
            blobUrlsRef.current = blobUrlsRef.current.filter((u) => u !== buf.completedData!.blobUrl);
          }
          incomingRef.current.delete(msg.id);
          setIncomingFilePrompts((prev) => prev.filter((p) => p.id !== msg.id));
          updateFileActivity(msg.id, {
            status: 'cancelled',
            speedBps: 0,
            etaSeconds: null,
            errorMessage: 'Đối phương đã hủy truyền',
          });
          break;
        }
      }
    },
    [
      clearPairingSession,
      markSlotAuthenticated,
      persistPairedList,
      prependActivity,
      sendControl,
      syncOnlineState,
      updateFileActivity,
    ]
  );

  const handleBinaryPacket = useCallback(
    (buffer: ArrayBuffer, slot: PeerSlot) => {
      if (!slot.authenticated) return;
      const decoded = decodeChunkPacket(buffer);
      if (!decoded) return;

      const buf = incomingRef.current.get(decoded.id);
      if (!buf || cancelledIdsRef.current.has(decoded.id)) return;

      buf.chunks[decoded.chunkIndex] = decoded.payload;
      buf.receivedChunks += 1;
      buf.bytesReceived += decoded.payload.byteLength;

      const now = Date.now();
      const dt = (now - buf.lastSampleTime) / 1000;
      if (dt >= 0.25) {
        const instantSpeed = (buf.bytesReceived - buf.lastSampleBytes) / dt;
        buf.smoothedSpeed =
          buf.smoothedSpeed === 0 ? instantSpeed : buf.smoothedSpeed * 0.65 + instantSpeed * 0.35;
        buf.lastSampleTime = now;
        buf.lastSampleBytes = buf.bytesReceived;
      }

      if (buf.awaitingConsent) {
        return;
      }

      if (now - buf.lastUiUpdate >= UI_UPDATE_INTERVAL_MS || buf.bytesReceived >= buf.size) {
        buf.lastUiUpdate = now;
        const progress = buf.size > 0 ? Math.min(99.9, (buf.bytesReceived / buf.size) * 100) : 100;
        const remainingBytes = Math.max(0, buf.size - buf.bytesReceived);
        const speed = buf.smoothedSpeed > 0 ? buf.smoothedSpeed : 0;
        const eta = speed > 0 ? remainingBytes / speed : null;

        updateFileActivity(buf.id, {
          status: 'transferring',
          progress,
          bytesTransferred: buf.bytesReceived,
          speedBps: speed,
          etaSeconds: eta,
        });
      }
    },
    [updateFileActivity]
  );

  const handleIncomingData = useCallback(
    async (data: unknown, slot: PeerSlot) => {
      if (typeof data === 'string') {
        try {
          const parsed = JSON.parse(data) as ControlMessage;
          if (parsed && typeof parsed.type === 'string') {
            handleControlMessage(parsed, slot);
          }
        } catch {
          // Ignore malformed control payload
        }
        return;
      }

      if (data instanceof ArrayBuffer) {
        handleBinaryPacket(data, slot);
        return;
      }

      if (ArrayBuffer.isView(data)) {
        const copy = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
        handleBinaryPacket(copy as ArrayBuffer, slot);
        return;
      }

      if (typeof Blob !== 'undefined' && data instanceof Blob) {
        const arrBuf = await data.arrayBuffer();
        handleBinaryPacket(arrBuf, slot);
      }
    },
    [handleBinaryPacket, handleControlMessage]
  );

  const setupSlot = useCallback(
    (
      conn: DataConnection,
      remoteId: string,
      options: {
        initiatedByMe: boolean;
        purpose: 'auth' | 'pair';
        pairPin?: string;
        onProbeFinished?: (slot: PeerSlot) => void;
      }
    ): PeerSlot => {
      const slot: PeerSlot = {
        conn,
        remoteId,
        deviceName:
          pairedDevicesRef.current.find((d) => d.peerId === remoteId)?.name || 'Thiết bị kết nối',
        deviceType:
          pairedDevicesRef.current.find((d) => d.peerId === remoteId)?.deviceType || 'desktop',
        purpose: options.purpose,
        authenticated: false,
        initiatedByMe: options.initiatedByMe,
        openedAt: Date.now(),
        heartbeatTimer: null,
        pongTimer: null,
        authRetryTimers: [],
        awaitingPong: false,
        cancelledProbe: false,
        pairPin: options.pairPin,
      };

      const sendAuthHello = () => {
        if (!mountedRef.current || !conn.open || slot.authenticated || slot.cancelledProbe) return;
        const trusted = pairedDevicesRef.current.find((d) => d.peerId === slot.remoteId);
        sendControl(conn, {
          type: 'AUTH_HELLO',
          deviceId: identityRef.current.deviceId,
          trustToken: trusted?.trustToken || '',
          deviceName: identityRef.current.deviceName,
          deviceType: identityRef.current.deviceType,
          isIos: Boolean(identityRef.current.isIos || isIosDevice()),
        });
      };

      const sendPairReq = () => {
        if (
          !mountedRef.current ||
          !conn.open ||
          slot.authenticated ||
          slot.cancelledProbe ||
          !options.pairPin
        ) {
          return;
        }
        sendControl(conn, {
          type: 'PAIR_REQ',
          pin: options.pairPin,
          deviceId: identityRef.current.deviceId,
          deviceName: identityRef.current.deviceName,
          deviceType: identityRef.current.deviceType,
          isIos: Boolean(identityRef.current.isIos || isIosDevice()),
        });
      };

      let didFinishProbe = false;
      const notifyProbeFinishedOnce = () => {
        if (didFinishProbe) return;
        didFinishProbe = true;
        options.onProbeFinished?.(slot);
      };

      const onOpen = () => {
        if (!mountedRef.current || slot.cancelledProbe) return;
        const dc = getUnderlyingDataChannel(conn);
        if (dc) {
          try {
            dc.binaryType = 'arraybuffer';
            dc.bufferedAmountLowThreshold = LOW_WATER_THRESHOLD;
          } catch {
            // Ignore
          }
        }

        if (options.purpose === 'pair' && options.pairPin) {
          sendPairReq();
          const retry = setTimeout(sendPairReq, 850);
          slot.authRetryTimers.push(retry);
          return;
        }

        // Every non-pairing DataChannel immediately sends AUTH_HELLO as its very first packet
        // with short retries in case iOS Safari drops the initial packet right on open.
        if (options.initiatedByMe) {
          sendAuthHello();
          AUTH_RETRY_DELAYS_MS.forEach((delay) => {
            const retry = setTimeout(sendAuthHello, delay);
            slot.authRetryTimers.push(retry);
          });
        }
      };

      const onClose = () => {
        stopSlotTimers(slot);

        // Remove from pending auth prompts if applicable
        pendingAuthSlotsRef.current.forEach((pendingSlot, key) => {
          if (pendingSlot === slot) {
            pendingAuthSlotsRef.current.delete(key);
            setPendingAuthPrompt((prev) => (prev?.slotKey === key ? null : prev));
          }
        });

        // Losing sibling probe or superseded glare connection -> ignore cleanly
        if (slot.cancelledProbe) {
          return;
        }

        const isCurrentSlot = peerSlotsRef.current.get(slot.remoteId) === slot;
        if (isCurrentSlot) {
          peerSlotsRef.current.delete(slot.remoteId);

          // Mark any in-flight incoming buffers belonging to active peer as error
          if (activePeerIdRef.current === slot.remoteId) {
            incomingRef.current.forEach((buf) => {
              updateFileActivity(buf.id, {
                status: 'error',
                speedBps: 0,
                etaSeconds: null,
                errorMessage: 'Kết nối bị ngắt giữa chừng',
              });
            });
            incomingRef.current.clear();
          }

          // When iOS is involved, forget the paired device as soon as it disconnects
          evictIfEphemeralIosPeer(slot.remoteId, slot.deviceName);
        }

        if (options.onProbeFinished && !isCurrentSlot) {
          notifyProbeFinishedOnce();
          return;
        }

        connectingSetRef.current.delete(slot.remoteId);
        syncOnlineState();

        // Schedule exponential backoff auto-reconnect only for non-iOS paired devices unless manually disconnected
        if (
          mountedRef.current &&
          shouldAutoReconnectPeer(slot.remoteId) &&
          !manualDisconnectRef.current.has(slot.remoteId)
        ) {
          scheduleReconnectRef.current(slot.remoteId);
        }
      };

      const onError = () => {
        if (slot.cancelledProbe) return;
        if (options.onProbeFinished && !slot.authenticated) {
          notifyProbeFinishedOnce();
          return;
        }
        if (peerSlotsRef.current.get(slot.remoteId) !== slot) {
          return;
        }
        connectingSetRef.current.delete(slot.remoteId);
        syncOnlineState();
      };

      conn.on('open', onOpen);
      conn.on('data', (data) => {
        void handleIncomingData(data, slot);
      });
      conn.on('close', onClose);
      conn.on('error', onError);

      if (conn.open) {
        onOpen();
      }
      return slot;
    },
    [evictIfEphemeralIosPeer, handleIncomingData, sendControl, shouldAutoReconnectPeer, stopSlotTimers, syncOnlineState, updateFileActivity]
  );

  useEffect(() => {
    setupSlotRef.current = setupSlot;
  }, [setupSlot]);

  // Exponential backoff auto-reconnect (2s, 5s, 10s, 20s, max 30s) for non-iOS OS pairs
  const scheduleReconnect = useCallback(
    (peerId: string) => {
      if (!mountedRef.current) return;
      if (manualDisconnectRef.current.has(peerId)) return;
      if (!shouldAutoReconnectPeer(peerId)) return;
      if (peerSlotsRef.current.get(peerId)?.conn.open) return;

      clearReconnectTimer(peerId);
      const attempt = backoffAttemptsRef.current.get(peerId) ?? 0;
      const delay = BACKOFF_DELAYS_MS[Math.min(attempt, BACKOFF_DELAYS_MS.length - 1)];
      backoffAttemptsRef.current.set(peerId, attempt + 1);

      const timer = setTimeout(() => {
        reconnectTimersRef.current.delete(peerId);
        dialPairedPeerRef.current(peerId, { resetBackoff: false, forceRestart: false });
      }, delay);
      reconnectTimersRef.current.set(peerId, timer);
    },
    [clearReconnectTimer, shouldAutoReconnectPeer]
  );

  const dialPairedPeer = useCallback(
    (peerId: string, options?: DialOptions) => {
      const resetBackoff = options?.resetBackoff ?? false;
      const forceRestart = options?.forceRestart ?? false;
      const extraHintId = options?.extraHintId?.trim();

      const peer = peerRef.current;
      if (!peer || peer.destroyed || !peer.open || !mountedRef.current) return;
      if (peerId === identityRef.current.deviceId) return;
      if (peerSlotsRef.current.get(peerId)?.conn.open) return;

      if (resetBackoff) {
        backoffAttemptsRef.current.set(peerId, 0);
        clearReconnectTimer(peerId);
        manualDisconnectRef.current.delete(peerId);
      }

      if (forceRestart) {
        cancelProbesForPeer(peerId);
      } else if (probeMapRef.current.has(peerId)) {
        // Keep healthy in-flight ICE probes alive on focus/visibility events!
        // Only append an extra freshly-discovered LAN transport ID if not already probed.
        const existingGroup = probeMapRef.current.get(peerId)!;
        if (
          !extraHintId ||
          extraHintId === identityRef.current.deviceId ||
          existingGroup.conns.has(extraHintId)
        ) {
          return;
        }
        try {
          const conn = peer.connect(extraHintId, { reliable: true, serialization: 'raw' });
          let authTimer: ReturnType<typeof setTimeout> | null = null;
          const finishExtra = (markStale: boolean) => {
            if (authTimer) clearTimeout(authTimer);
            const entry = existingGroup.conns.get(extraHintId);
            if (!entry) return;
            clearTimeout(entry.timeout);
            existingGroup.conns.delete(extraHintId);
            if (
              markStale &&
              extraHintId !== peerId &&
              liveTransportIdsRef.current.get(peerId) === extraHintId
            ) {
              liveTransportIdsRef.current.delete(peerId);
            }
            if (
              probeMapRef.current.get(peerId) === existingGroup &&
              existingGroup.pendingTimers === 0 &&
              existingGroup.conns.size === 0
            ) {
              probeMapRef.current.delete(peerId);
              connectingSetRef.current.delete(peerId);
              syncOnlineState();
              if (
                mountedRef.current &&
                !peerSlotsRef.current.get(peerId)?.conn.open &&
                !manualDisconnectRef.current.has(peerId)
              ) {
                scheduleReconnect(peerId);
              }
            }
          };
          const timeout = setTimeout(() => {
            if (!conn.open) {
              const entry = existingGroup.conns.get(extraHintId);
              if (entry?.slot) {
                entry.slot.cancelledProbe = true;
                stopSlotTimers(entry.slot);
              }
              try {
                conn.close();
              } catch {
                // Ignore
              }
              finishExtra(true);
            }
          }, PROBE_TIMEOUT_MS);
          const entry = { conn, slot: null as PeerSlot | null, timeout };
          existingGroup.conns.set(extraHintId, entry);
          conn.on('open', () => {
            clearTimeout(timeout);
            authTimer = setTimeout(() => {
              if (entry.slot && !entry.slot.authenticated && !entry.slot.cancelledProbe) {
                entry.slot.cancelledProbe = true;
                stopSlotTimers(entry.slot);
                try {
                  conn.close();
                } catch {
                  // Ignore
                }
                finishExtra(true);
              }
            }, AUTH_HANDSHAKE_TIMEOUT_MS);
          });
          entry.slot = setupSlot(conn, peerId, {
            initiatedByMe: true,
            purpose: 'auth',
            onProbeFinished: () => finishExtra(false),
          });
        } catch {
          // Ignore extra probe error; existing probes continue
        }
        return;
      } else if (connectingSetRef.current.has(peerId)) {
        return;
      }

      // Build ordered, deduplicated candidate PeerJS IDs (capped for iOS WebKit socket limits):
      // 1. Live LAN sighting ID (fastest when on same Wi-Fi)
      // 2. Last remembered transport slot from 2cdrop_paired_devices
      // 3. Base canonical deviceId + deterministic fallback slots (-1, -2, -3)
      const pairedEntry = pairedDevicesRef.current.find((d) => d.peerId === peerId);
      const rawCandidates = [
        extraHintId,
        liveTransportIdsRef.current.get(peerId),
        pairedEntry?.lastTransportId,
        ...getDeterministicTransportIds(peerId),
      ];
      const candidates: string[] = [];
      for (const raw of rawCandidates) {
        const clean = raw?.trim();
        if (clean && clean !== identityRef.current.deviceId && !candidates.includes(clean)) {
          candidates.push(clean);
          if (candidates.length >= MAX_PROBE_CANDIDATES) break;
        }
      }
      if (candidates.length === 0) return;

      const group: ProbeGroup = {
        timers: [],
        pendingTimers: candidates.length,
        conns: new Map(),
      };
      probeMapRef.current.set(peerId, group);
      connectingSetRef.current.add(peerId);
      syncOnlineState();

      const checkAllProbesDone = () => {
        if (probeMapRef.current.get(peerId) !== group) return;
        if (group.pendingTimers > 0 || group.conns.size > 0) return;
        probeMapRef.current.delete(peerId);
        connectingSetRef.current.delete(peerId);
        syncOnlineState();
        if (
          mountedRef.current &&
          !peerSlotsRef.current.get(peerId)?.conn.open &&
          !manualDisconnectRef.current.has(peerId)
        ) {
          scheduleReconnect(peerId);
        }
      };

      const launchProbe = (targetId: string) => {
        if (
          !mountedRef.current ||
          peerRef.current !== peer ||
          peer.destroyed ||
          !peer.open ||
          probeMapRef.current.get(peerId) !== group ||
          peerSlotsRef.current.get(peerId)?.conn.open
        ) {
          checkAllProbesDone();
          return;
        }

        let authTimer: ReturnType<typeof setTimeout> | null = null;

        const finishOne = (markStale: boolean) => {
          if (authTimer) {
            clearTimeout(authTimer);
            authTimer = null;
          }
          const entry = group.conns.get(targetId);
          if (!entry) return;
          clearTimeout(entry.timeout);
          group.conns.delete(targetId);
          if (markStale && targetId !== peerId && liveTransportIdsRef.current.get(peerId) === targetId) {
            liveTransportIdsRef.current.delete(peerId);
          }
          checkAllProbesDone();
        };

        try {
          const conn = peer.connect(targetId, {
            reliable: true,
            serialization: 'raw',
          });

          const timeout = setTimeout(() => {
            if (!conn.open) {
              const entry = group.conns.get(targetId);
              if (entry?.slot) {
                entry.slot.cancelledProbe = true;
                stopSlotTimers(entry.slot);
              }
              try {
                conn.close();
              } catch {
                // Ignore
              }
              finishOne(true);
            }
          }, PROBE_TIMEOUT_MS);

          const entry = { conn, slot: null as PeerSlot | null, timeout };
          group.conns.set(targetId, entry);

          conn.on('open', () => {
            clearTimeout(timeout);
            // If a DataChannel opens on a half-dead iOS socket and AUTH_OK never arrives,
            // release it after AUTH_HANDSHAKE_TIMEOUT_MS so auto-reconnect never gets stuck.
            authTimer = setTimeout(() => {
              if (entry.slot && !entry.slot.authenticated && !entry.slot.cancelledProbe) {
                entry.slot.cancelledProbe = true;
                stopSlotTimers(entry.slot);
                try {
                  conn.close();
                } catch {
                  // Ignore
                }
                finishOne(true);
              }
            }, AUTH_HANDSHAKE_TIMEOUT_MS);
          });

          entry.slot = setupSlot(conn, peerId, {
            initiatedByMe: true,
            purpose: 'auth',
            onProbeFinished: () => finishOne(false),
          });
        } catch {
          if (targetId !== peerId && liveTransportIdsRef.current.get(peerId) === targetId) {
            liveTransportIdsRef.current.delete(peerId);
          }
          checkAllProbesDone();
        }
      };

      candidates.forEach((targetId, idx) => {
        if (idx === 0) {
          group.pendingTimers -= 1;
          launchProbe(targetId);
        } else {
          const timer = setTimeout(() => {
            if (probeMapRef.current.get(peerId) !== group) return;
            group.pendingTimers = Math.max(0, group.pendingTimers - 1);
            launchProbe(targetId);
          }, idx * PROBE_STAGGER_MS);
          group.timers.push(timer);
        }
      });
    },
    [cancelProbesForPeer, clearReconnectTimer, scheduleReconnect, setupSlot, stopSlotTimers, syncOnlineState]
  );

  const notifyPairedPeerSighting = useCallback(
    (canonicalPeerId: string, liveTransportId?: string) => {
      if (!canonicalPeerId || canonicalPeerId === identityRef.current.deviceId) return;
      const cleanTransport = liveTransportId?.trim() || canonicalPeerId;
      const prevTransport = liveTransportIdsRef.current.get(canonicalPeerId);
      liveTransportIdsRef.current.set(canonicalPeerId, cleanTransport);

      if (!shouldAutoReconnectPeer(canonicalPeerId)) return;
      if (manualDisconnectRef.current.has(canonicalPeerId)) return;
      if (peerSlotsRef.current.get(canonicalPeerId)?.conn.open) return;

      // Never abort an in-flight WebRTC handshake just because a periodic LAN poll refreshed;
      // either start dialing if idle or add the newly discovered transport ID as an extra probe.
      if (!connectingSetRef.current.has(canonicalPeerId) || prevTransport !== cleanTransport) {
        dialPairedPeerRef.current(canonicalPeerId, {
          resetBackoff: true,
          forceRestart: false,
          extraHintId: cleanTransport,
        });
      }
    },
    [shouldAutoReconnectPeer]
  );

  useEffect(() => {
    scheduleReconnectRef.current = scheduleReconnect;
  }, [scheduleReconnect]);

  useEffect(() => {
    dialPairedPeerRef.current = dialPairedPeer;
  }, [dialPairedPeer]);

  const reconnectAllPaired = useCallback(
    (resetBackoff: boolean, forceRestart = false) => {
      const list = pairedDevicesRef.current;
      for (const device of list) {
        if (!shouldAutoReconnectPeer(device.peerId)) continue;
        if (!peerSlotsRef.current.get(device.peerId)?.conn.open) {
          dialPairedPeerRef.current(device.peerId, { resetBackoff, forceRestart });
        }
      }
    },
    [shouldAutoReconnectPeer]
  );

  const pairWithQrPayload = useCallback(
    (pairId: string, pin: string, transportId?: string) => {
      const cleanId = pairId.trim();
      const dialTarget = transportId?.trim() || cleanId;
      const cleanPin = pin.trim();
      if (!cleanId || !/^\d{6}$/.test(cleanPin)) {
        onNotifyRef.current('Mã QR ghép đôi không hợp lệ.', 'error');
        return;
      }
      if (cleanId === identityRef.current.deviceId) {
        onNotifyRef.current('Bạn không thể ghép đôi với chính thiết bị này.', 'info');
        cleanPairParamsFromUrl();
        return;
      }

      const peer = peerRef.current;
      if (!peer || peer.destroyed || !peer.open) {
        pendingUrlPairRef.current = { pairId: cleanId, pin: cleanPin, transportId: dialTarget };
        setConnectionState('connecting');
        return;
      }

      setErrorMessage(null);
      setConnectionState('connecting');
      onNotifyRef.current('Đang gửi yêu cầu ghép đôi bảo mật...', 'info');

      try {
        const conn = peer.connect(dialTarget, {
          reliable: true,
          serialization: 'raw',
        });
        setupSlot(conn, cleanId, {
          initiatedByMe: true,
          purpose: 'pair',
          pairPin: cleanPin,
        });
      } catch {
        setErrorMessage('Không thể kết nối tới thiết bị đang hiển thị mã QR.');
        setConnectionState('error');
      }
    },
    [setupSlot]
  );

  const connectToRoom = useCallback(
    (rawTargetId: string, canonicalDeviceId?: string) => {
      const targetId = normalizeDialTarget(rawTargetId);
      const canonicalId = canonicalDeviceId?.trim() || targetId;
      if (!targetId || canonicalId === identityRef.current.deviceId) {
        onNotifyRef.current('Mã thiết bị hoặc mã phòng không hợp lệ.', 'error');
        return;
      }

      if (targetId !== canonicalId) {
        liveTransportIdsRef.current.set(canonicalId, targetId);
      }

      const peer = peerRef.current;
      if (!peer || peer.destroyed || !peer.open) {
        pendingUrlRoomRef.current = targetId;
        setConnectionState('connecting');
        return;
      }

      manualDisconnectRef.current.delete(canonicalId);
      setErrorMessage(null);

      // If already authenticated & online, just focus it
      if (peerSlotsRef.current.get(canonicalId)?.conn.open) {
        activePeerIdRef.current = canonicalId;
        setActivePeerId(canonicalId);
        syncOnlineState();
        return;
      }

      // If this is already a remembered paired device, use multi-slot probing (-1..-3)
      // so manual/LAN taps also succeed when the peer is on a fallback slot.
      if (pairedDevicesRef.current.some((d) => d.peerId === canonicalId)) {
        dialPairedPeer(canonicalId, {
          resetBackoff: true,
          forceRestart: true,
          extraHintId: targetId,
        });
        return;
      }

      connectingSetRef.current.add(canonicalId);
      syncOnlineState();
      try {
        const conn = peer.connect(targetId, {
          reliable: true,
          serialization: 'raw',
        });
        setupSlot(conn, canonicalId, { initiatedByMe: true, purpose: 'auth' });
      } catch {
        connectingSetRef.current.delete(canonicalId);
        setErrorMessage('Không thể kết nối tới thiết bị kia.');
        setConnectionState('error');
      }
    },
    [dialPairedPeer, setupSlot, syncOnlineState]
  );

  const destroyPeer = useCallback(() => {
    clearAllReconnectTimers();
    cancelAllProbes();
    if (idRetryTimerRef.current) {
      clearTimeout(idRetryTimerRef.current);
      idRetryTimerRef.current = null;
    }
    if (reclaimTimerRef.current) {
      clearTimeout(reclaimTimerRef.current);
      reclaimTimerRef.current = null;
    }
    peerSlotsRef.current.forEach((slot) => {
      slot.cancelledProbe = true;
      stopSlotTimers(slot);
      try {
        slot.conn.close();
      } catch {
        // Ignore
      }
    });
    peerSlotsRef.current.clear();
    pendingAuthSlotsRef.current.forEach((slot) => {
      slot.cancelledProbe = true;
      stopSlotTimers(slot);
      try {
        slot.conn.close();
      } catch {
        // Ignore
      }
    });
    pendingAuthSlotsRef.current.clear();
    connectingSetRef.current.clear();
    if (peerRef.current) {
      try {
        peerRef.current.disconnect();
      } catch {
        // Ignore
      }
      try {
        peerRef.current.destroy();
      } catch {
        // Ignore
      }
      peerRef.current = null;
    }
  }, [cancelAllProbes, clearAllReconnectTimers, stopSlotTimers]);

  const initPersistentPeer = useCallback((overrideTransportId?: string, slotIndex = 0) => {
    destroyPeer();
    setErrorMessage(null);
    setConnectionState('initializing');

    const myId = identityRef.current.deviceId;
    const desiredPeerId = overrideTransportId || getDeterministicSlotId(myId, slotIndex);
    const isFallback = desiredPeerId !== myId;
    fallbackSlotIndexRef.current = slotIndex;
    usingFallbackTransportRef.current = isFallback;
    transportPeerIdRef.current = desiredPeerId;
    setDialPeerId(desiredPeerId);

    let peer: Peer;
    try {
      peer = new Peer(desiredPeerId, {
        config: {
          iceServers: ICE_SERVERS,
          iceCandidatePoolSize: 1,
        },
        debug: 0,
      });
    } catch {
      setErrorMessage('Không thể khởi tạo kết nối WebRTC trên trình duyệt này.');
      setConnectionState('error');
      return;
    }
    peerRef.current = peer;

    peer.on('open', (assignedId) => {
      if (!mountedRef.current || peerRef.current !== peer) return;
      idCollisionRetriesRef.current = 0;
      transportPeerIdRef.current = assignedId || desiredPeerId;
      setDialPeerId(transportPeerIdRef.current);
      setErrorMessage(null);
      setConnectionState('waiting');

      // Keep any already-displayed pairing QR synced with the live reachable transport ID
      if (pairingSessionRef.current) {
        const currentSession = pairingSessionRef.current;
        const nextUrl = buildPairUrl(
          myId,
          currentSession.pin,
          isFallback ? transportPeerIdRef.current : undefined
        );
        if (nextUrl !== currentSession.qrUrl) {
          const updatedSession: PairingPinSession = { ...currentSession, qrUrl: nextUrl };
          pairingSessionRef.current = updatedSession;
          setPairingSession(updatedSession);
        }
      }

      // Handle queued URL QR pairing (?pair=...&pin=...&tid=...) immediately
      if (pendingUrlPairRef.current) {
        const queued = pendingUrlPairRef.current;
        pendingUrlPairRef.current = null;
        pairWithQrPayload(queued.pairId, queued.pin, queued.transportId);
      } else if (pendingUrlRoomRef.current) {
        const queuedRoom = pendingUrlRoomRef.current;
        pendingUrlRoomRef.current = null;
        connectToRoom(queuedRoom);
      }

      // Silently auto-connect to every saved device in 2cdrop_paired_devices
      // probing base ID + deterministic slots (-1, -2, -3) + cached transportId
      reconnectAllPaired(true);

      // Broadcast our exact live transportId over encrypted MQTT rendezvous so paired
      // Windows <-> iOS devices find each other immediately even on fallback slots.
      publishPairPresenceRef.current('online', undefined, true);
      publishPairPresenceRef.current('who', undefined, false);

      // If running temporarily on a fallback slot because PeerJS cloud held a stale
      // zombie socket after reload/iOS wake, quietly reclaim the exact fixed deviceId when completely idle.
      if (isFallback) {
        reclaimTimerRef.current = setTimeout(() => {
          if (!mountedRef.current || peerRef.current !== peer) return;
          if (
            document.visibilityState === 'visible' &&
            peerSlotsRef.current.size === 0 &&
            connectingSetRef.current.size === 0 &&
            !pairingSessionRef.current
          ) {
            idCollisionRetriesRef.current = 0;
            initPersistentPeer(undefined, 0);
          }
        }, ZOMBIE_ID_RECLAIM_DELAY_MS);
      }
    });

    peer.on('connection', (incomingConn) => {
      if (!mountedRef.current || peerRef.current !== peer) return;
      setupSlot(incomingConn, incomingConn.peer, {
        initiatedByMe: false,
        purpose: 'auth',
      });
    });

    peer.on('disconnected', () => {
      if (!mountedRef.current || peerRef.current !== peer) return;
      if (!peer.destroyed) {
        try {
          peer.reconnect();
        } catch {
          // Ignore
        }
      }
    });

    peer.on('error', (err) => {
      if (!mountedRef.current || peerRef.current !== peer) return;
      const errType = (err as { type?: string }).type;

      // Fast F5 / iOS Safari zombie socket collision handling:
      // 1 quick retry on base ID, then deterministic slots (-1, -2, -3) so the paired
      // device can always reach us automatically on subsequent app opens.
      if (errType === 'unavailable-id') {
        if (slotIndex === 0 && idCollisionRetriesRef.current < MAX_ID_COLLISION_RETRIES) {
          idCollisionRetriesRef.current += 1;
          idRetryTimerRef.current = setTimeout(() => {
            if (mountedRef.current) initPersistentPeer(undefined, 0);
          }, ID_COLLISION_RETRY_DELAY_MS);
          return;
        }

        // Only warn about duplicate tab if BroadcastChannel actually detected another LIVE tab!
        if (otherTabAliveRef.current) {
          setDuplicateTabWarning(true);
          setErrorMessage(
            'Định danh thiết bị đang được dùng ở một tab khác. Hãy đóng tab trùng rồi thử lại.'
          );
          setConnectionState('error');
          return;
        }

        // Step through deterministic reachable slots (-1, -2, -3) before last-resort random suffix
        const nextSlotIndex = slotIndex + 1;
        if (nextSlotIndex <= FALLBACK_SLOT_INDICES.length) {
          initPersistentPeer(undefined, nextSlotIndex);
          return;
        }

        const fallbackId = createFallbackTransportId(myId);
        initPersistentPeer(fallbackId, nextSlotIndex);
        return;
      }

      if (errType === 'peer-unavailable') {
        const msg = String(err.message || '');
        const match = msg.match(/peer\s+([^\s]+)/i);
        const failedTargetId = match?.[1]?.trim();

        // First match against active multi-slot probes so one dead slot never kills sibling probes
        let handledByProbe = false;
        probeMapRef.current.forEach((group, canonicalId) => {
          group.conns.forEach((entry, targetId) => {
            if (failedTargetId ? targetId === failedTargetId : msg.includes(targetId)) {
              handledByProbe = true;
              clearTimeout(entry.timeout);
              if (entry.slot) {
                entry.slot.cancelledProbe = true;
                stopSlotTimers(entry.slot);
              }
              try {
                entry.conn.close();
              } catch {
                // Ignore
              }
              group.conns.delete(targetId);
              if (targetId !== canonicalId && liveTransportIdsRef.current.get(canonicalId) === targetId) {
                liveTransportIdsRef.current.delete(canonicalId);
              }
              if (group.pendingTimers === 0 && group.conns.size === 0) {
                probeMapRef.current.delete(canonicalId);
                connectingSetRef.current.delete(canonicalId);
                if (
                  mountedRef.current &&
                  !peerSlotsRef.current.get(canonicalId)?.conn.open &&
                  !manualDisconnectRef.current.has(canonicalId) &&
                  shouldAutoReconnectPeer(canonicalId)
                ) {
                  scheduleReconnect(canonicalId);
                }
              }
            }
          });
        });

        if (!handledByProbe) {
          connectingSetRef.current.forEach((targetId) => {
            const cachedTransport = liveTransportIdsRef.current.get(targetId);
            const matched =
              msg.includes(targetId) || (cachedTransport ? msg.includes(cachedTransport) : false);
            if (matched && !probeMapRef.current.has(targetId)) {
              connectingSetRef.current.delete(targetId);
              if (cachedTransport && cachedTransport !== targetId) {
                liveTransportIdsRef.current.delete(targetId);
              }
              if (shouldAutoReconnectPeer(targetId)) {
                scheduleReconnect(targetId);
              }
            }
          });
        }
        syncOnlineState();
        return;
      }

      const message =
        errType === 'network' || errType === 'server-error' || errType === 'socket-error'
          ? 'Không thể kết nối máy chủ tín hiệu WebRTC. Hãy kiểm tra mạng và thử lại.'
          : err.message || 'Đã xảy ra lỗi kết nối.';
      setErrorMessage(message);
      setConnectionState('error');
    });
  }, [connectToRoom, destroyPeer, pairWithQrPayload, reconnectAllPaired, scheduleReconnect, setupSlot, shouldAutoReconnectPeer, stopSlotTimers, syncOnlineState]);

  // Initial mount: request persistent storage (prevents iOS eviction), read URL params, and boot Peer
  useEffect(() => {
    mountedRef.current = true;
    try {
      void navigator.storage?.persist?.();
    } catch {
      // Ignore
    }
    const params = new URLSearchParams(window.location.search);
    const urlPair = params.get('pair');
    const urlPin = params.get('pin');
    const urlTid = params.get('tid') || undefined;
    const urlRoom = params.get('room');

    if (urlPair && urlPin && /^\d{6}$/.test(urlPin.trim())) {
      pendingUrlPairRef.current = { pairId: urlPair.trim(), pin: urlPin.trim(), transportId: urlTid };
    } else if (urlRoom && normalizeRoomId(urlRoom).length >= 4) {
      pendingUrlRoomRef.current = normalizeDialTarget(urlRoom);
    }

    initPersistentPeer();

    // Release PeerJS signaling ID cleanly on pagehide/beforeunload (essential on iOS Safari)
    // so reloading or switching apps does not hold a zombie unavailable-id on 0.peerjs.com.
    const handleCleanShutdown = () => {
      sendSyncByeRef.current();
      destroyPeer();
    };

    // Instant reconnect on tab wake / screen unlock, focus, bfcache restore (iOS), or Wi-Fi change
    const wakeAndReconnect = () => {
      getSharedMqttSignal()?.ensureConnected();
      const peer = peerRef.current;
      if (!peer || peer.destroyed) {
        idCollisionRetriesRef.current = 0;
        initPersistentPeer(undefined, 0);
        return;
      }
      const rawSocket = (peer as Peer & { socket?: { _socket?: WebSocket } }).socket?._socket;
      const socketClosed = rawSocket && rawSocket.readyState >= WebSocket.CLOSING;
      if (peer.disconnected || socketClosed) {
        try {
          peer.reconnect();
        } catch {
          idCollisionRetriesRef.current = 0;
          initPersistentPeer(undefined, 0);
          return;
        }
      }
      // Quickly probe any already-open slots with a short PING so zombie half-open
      // DataChannels left over after iOS app switch or Windows sleep recycle fast.
      peerSlotsRef.current.forEach((slot) => {
        if (slot.authenticated && slot.conn.open && !slot.awaitingPong) {
          slot.awaitingPong = true;
          sendControl(slot.conn, { type: 'PING' });
          if (slot.pongTimer) clearTimeout(slot.pongTimer);
          slot.pongTimer = setTimeout(() => {
            if (slot.awaitingPong) {
              stopSlotTimers(slot);
              try {
                slot.conn.close();
              } catch {
                // Ignore; onClose triggers reconnect
              }
            }
          }, WAKE_PING_TIMEOUT_MS);
        }
      });
      publishPairPresenceRef.current('online', undefined, true);
      publishPairPresenceRef.current('who', undefined, false);
      reconnectAllPaired(true, false);
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        wakeAndReconnect();
      }
    };

    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        wakeAndReconnect();
      }
    };

    window.addEventListener('pagehide', handleCleanShutdown);
    window.addEventListener('beforeunload', handleCleanShutdown);
    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener('focus', wakeAndReconnect);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', wakeAndReconnect);

    return () => {
      mountedRef.current = false;
      window.removeEventListener('pagehide', handleCleanShutdown);
      window.removeEventListener('beforeunload', handleCleanShutdown);
      window.removeEventListener('pageshow', handlePageShow);
      window.removeEventListener('focus', wakeAndReconnect);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', wakeAndReconnect);
      clearPairingSession();
      destroyPeer();
      blobUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
      blobUrlsRef.current = [];
    };
    // Run once on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pairedRendezvousKey = pairedDevices
    .map((d) => `${d.peerId}:${d.trustToken}:${d.isIos ? '1' : '0'}`)
    .sort()
    .join('|');

  // Direct AES-GCM-256 encrypted WebRTC signaling & per-device retained presence over our
  // 3-broker MQTT mesh. Eliminates 0.peerjs.com zombie IDs, retained-message overwrites, and
  // single-broker blackholes for Windows <-> iOS Open #2+ auto-reconnect.
  useEffect(() => {
    const client = getSharedMqttSignal();
    const activePaired = pairedDevicesRef.current.filter(
      (d) => Boolean(d.peerId && d.trustToken)
    );
    if (!client || activePaired.length === 0) {
      publishPairPresenceRef.current = () => {};
      sendSyncByeRef.current = () => {};
      triggerDirectReconnectRef.current = () => {};
      return;
    }

    let cancelled = false;
    const localSessionId = createSessionNonce();
    const unsubs: Array<() => void> = [];

    interface PairChannelEntry {
      device: PairedDevice;
      myPresenceTopic: string;
      partnerPresenceTopic: string;
      mySignalTopic: string;
      partnerSignalTopic: string;
      aesKey: CryptoKey;
      lastPartnerSessionId: string | null;
      cachedBye: string | null;
    }

    interface DirectNegotiation {
      pc: RTCPeerConnection;
      offerId: string;
      role: 'offerer' | 'answerer';
      pendingIce: RTCIceCandidateInit[];
      timeoutTimer: ReturnType<typeof setTimeout>;
      attached: boolean;
      adapter?: DirectDataConnection;
    }

    const channelMap = new Map<string, PairChannelEntry>();
    const negotiations = new Map<string, DirectNegotiation>();
    const fallbackOfferTimers = new Map<string, ReturnType<typeof setTimeout>>();

    const clearFallbackOfferTimer = (peerId: string) => {
      const t = fallbackOfferTimers.get(peerId);
      if (t) {
        clearTimeout(t);
        fallbackOfferTimers.delete(peerId);
      }
    };

    const cleanupNegotiation = (peerId: string, onlyOfferId?: string) => {
      const neg = negotiations.get(peerId);
      if (!neg) return;
      if (onlyOfferId && neg.offerId !== onlyOfferId) return;
      clearTimeout(neg.timeoutTimer);
      negotiations.delete(peerId);
      if (!neg.attached) {
        if (neg.adapter) {
          neg.adapter.close();
        } else {
          try {
            neg.pc.close();
          } catch {
            // Ignore
          }
        }
      }
    };

    const sendEncrypted = (topic: string, aesKey: CryptoKey, packet: PairSignalPacket, retain = false) => {
      void encryptSignalPayload(aesKey, packet).then((encoded) => {
        if (!encoded || cancelled || !client.isConnected()) return;
        client.publish(topic, encoded, retain);
      });
    };

    const prepareByePacket = async (entry: PairChannelEntry) => {
      const packet: PairSignalPacket = {
        type: 'bye',
        sessionId: localSessionId,
        deviceId: identityRef.current.deviceId,
        transportId: transportPeerIdRef.current,
        ts: Date.now(),
      };
      const encoded = await encryptSignalPayload(entry.aesKey, packet);
      if (encoded && !cancelled) {
        entry.cachedBye = encoded;
      }
    };

    const hasHealthySlot = (peerId: string): boolean => {
      const slot = peerSlotsRef.current.get(peerId);
      return Boolean(slot && slot.authenticated && slot.conn.open && !slot.awaitingPong);
    };

    const publishPresence = (
      type: 'online' | 'who' | 'bye',
      targetDevice?: PairedDevice,
      retain = true
    ) => {
      if (!client.isConnected()) return;
      const targets = targetDevice
        ? [channelMap.get(targetDevice.peerId)].filter((x): x is PairChannelEntry => Boolean(x))
        : Array.from(channelMap.values()).filter((entry) =>
            type === 'bye' ? true : shouldAutoReconnectPeer(entry.device.peerId)
          );

      for (const entry of targets) {
        if (type === 'online') {
          const onlinePacket: PairSignalPacket = {
            type: 'online',
            sessionId: localSessionId,
            deviceId: identityRef.current.deviceId,
            transportId: transportPeerIdRef.current.startsWith('2cdrop-')
              ? transportPeerIdRef.current
              : undefined,
            deviceName: identityRef.current.deviceName,
            deviceType: identityRef.current.deviceType,
            ts: Date.now(),
          };
          sendEncrypted(entry.myPresenceTopic, entry.aesKey, onlinePacket, retain);
          void prepareByePacket(entry);
        } else if (type === 'who') {
          if (
            !hasHealthySlot(entry.device.peerId) &&
            !manualDisconnectRef.current.has(entry.device.peerId) &&
            (Boolean(targetDevice) || shouldAutoReconnectPeer(entry.device.peerId))
          ) {
            const pingPacket: PairSignalPacket = {
              type: 'ping',
              sessionId: localSessionId,
              deviceId: identityRef.current.deviceId,
              transportId: transportPeerIdRef.current.startsWith('2cdrop-')
                ? transportPeerIdRef.current
                : undefined,
              deviceName: identityRef.current.deviceName,
              deviceType: identityRef.current.deviceType,
              ts: Date.now(),
            };
            sendEncrypted(entry.partnerSignalTopic, entry.aesKey, pingPacket, false);
          }
        } else if (type === 'bye') {
          if (entry.cachedBye) {
            client.publish(entry.myPresenceTopic, entry.cachedBye, true);
          }
        }
      }
    };

    const sendSyncBye = () => {
      if (!client.isConnected()) return;
      channelMap.forEach((entry) => {
        if (entry.cachedBye) {
          client.publish(entry.myPresenceTopic, entry.cachedBye, true);
        }
      });
    };

    const attachDataChannel = (
      pc: RTCPeerConnection,
      dc: RTCDataChannel,
      entry: PairChannelEntry,
      neg: DirectNegotiation,
      initiatedByMe: boolean
    ) => {
      const peerId = entry.device.peerId;
      const adapter = new DirectDataConnection(pc, dc, peerId);
      neg.adapter = adapter;

      const handleOpen = () => {
        if (neg.attached || cancelled) return;
        neg.attached = true;
        clearTimeout(neg.timeoutTimer);
        clearFallbackOfferTimer(peerId);
        if (negotiations.get(peerId) === neg) {
          negotiations.delete(peerId);
        }
        setupSlotRef.current(adapter as unknown as DataConnection, peerId, {
          initiatedByMe,
          purpose: 'auth',
        });
      };

      adapter.on('open', handleOpen);
      adapter.on('close', () => {
        if (!neg.attached) {
          cleanupNegotiation(peerId, neg.offerId);
          if (!hasHealthySlot(peerId)) {
            connectingSetRef.current.delete(peerId);
            syncOnlineState();
          }
        }
      });

      if (adapter.open) {
        handleOpen();
      }
    };

    const startDirectOffer = async (entry: PairChannelEntry, force = false) => {
      const peerId = entry.device.peerId;
      if (cancelled || !client.isConnected()) return;
      if (manualDisconnectRef.current.has(peerId)) return;
      if (!force && hasHealthySlot(peerId)) return;
      if (!force && negotiations.has(peerId)) return;
      if (typeof RTCPeerConnection === 'undefined') return;

      clearFallbackOfferTimer(peerId);
      cleanupNegotiation(peerId);

      const offerId = createSessionNonce();
      let pc: RTCPeerConnection;
      try {
        pc = new RTCPeerConnection({
          iceServers: ICE_SERVERS,
          iceCandidatePoolSize: 1,
        });
      } catch {
        return;
      }

      const timeoutTimer = setTimeout(() => {
        cleanupNegotiation(peerId, offerId);
        if (!hasHealthySlot(peerId)) {
          connectingSetRef.current.delete(peerId);
          syncOnlineState();
        }
      }, DIRECT_NEGOTIATION_TIMEOUT_MS);

      const neg: DirectNegotiation = {
        pc,
        offerId,
        role: 'offerer',
        pendingIce: [],
        timeoutTimer,
        attached: false,
      };
      negotiations.set(peerId, neg);
      connectingSetRef.current.add(peerId);
      syncOnlineState();

      const dc = pc.createDataChannel('2cdrop', { ordered: true });
      try {
        dc.binaryType = 'arraybuffer';
      } catch {
        // Ignore
      }
      attachDataChannel(pc, dc, entry, neg, true);

      pc.onicecandidate = (event) => {
        if (!event.candidate || cancelled) return;
        const icePacket: PairSignalPacket = {
          type: 'ice',
          sessionId: localSessionId,
          deviceId: identityRef.current.deviceId,
          offerId,
          candidate: event.candidate.toJSON(),
          ts: Date.now(),
        };
        sendEncrypted(entry.partnerSignalTopic, entry.aesKey, icePacket, false);
      };

      try {
        const offer = await pc.createOffer();
        if (cancelled || pc.signalingState === 'closed') return;
        await pc.setLocalDescription(offer);
        // Bundle initial host + srflx ICE candidates into the SDP for ultra-fast iOS open
        await waitForIceGathering(pc, 1000);
        if (cancelled || negotiations.get(peerId) !== neg || !pc.localDescription) return;
        const offerPacket: PairSignalPacket = {
          type: 'offer',
          sessionId: localSessionId,
          deviceId: identityRef.current.deviceId,
          transportId: transportPeerIdRef.current.startsWith('2cdrop-')
            ? transportPeerIdRef.current
            : undefined,
          deviceName: identityRef.current.deviceName,
          deviceType: identityRef.current.deviceType,
          offerId,
          sdp: pc.localDescription.toJSON(),
          ts: Date.now(),
        };
        sendEncrypted(entry.partnerSignalTopic, entry.aesKey, offerPacket, false);
      } catch {
        cleanupNegotiation(peerId, offerId);
      }
    };

    const scheduleDirectAttempt = (entry: PairChannelEntry, force = false) => {
      const peerId = entry.device.peerId;
      if (cancelled || manualDisconnectRef.current.has(peerId)) return;
      if (!force && hasHealthySlot(peerId)) return;

      const preferOfferer = identityRef.current.deviceId > peerId;
      if (preferOfferer) {
        void startDirectOffer(entry, force);
        return;
      }

      // Lower-ID device wakes the preferred offerer immediately, then falls back to offering
      // itself if no offer arrives within DIRECT_OFFER_FALLBACK_DELAY_MS.
      publishPresence('who', entry.device, false);
      clearFallbackOfferTimer(peerId);
      const timer = setTimeout(() => {
        fallbackOfferTimers.delete(peerId);
        if (!cancelled && !hasHealthySlot(peerId) && !negotiations.has(peerId)) {
          void startDirectOffer(entry, false);
        }
      }, DIRECT_OFFER_FALLBACK_DELAY_MS);
      fallbackOfferTimers.set(peerId, timer);
    };

    const handleIncomingOffer = async (entry: PairChannelEntry, msg: PairSignalPacket) => {
      const peerId = entry.device.peerId;
      if (!msg.sdp || !msg.offerId || typeof RTCPeerConnection === 'undefined') return;
      if (manualDisconnectRef.current.has(peerId)) return;

      const existingNeg = negotiations.get(peerId);
      const partnerReloaded =
        Boolean(entry.lastPartnerSessionId) && entry.lastPartnerSessionId !== msg.sessionId;
      entry.lastPartnerSessionId = msg.sessionId;

      if (hasHealthySlot(peerId) && !partnerReloaded) {
        return;
      }

      // Simultaneous offer glare: higher deviceId's offer ALWAYS wins deterministically
      if (existingNeg && existingNeg.role === 'offerer' && !existingNeg.attached) {
        if (identityRef.current.deviceId > peerId) {
          return;
        }
        cleanupNegotiation(peerId);
      } else if (existingNeg && existingNeg.offerId === msg.offerId) {
        return;
      } else if (existingNeg) {
        cleanupNegotiation(peerId);
      }

      clearFallbackOfferTimer(peerId);

      let pc: RTCPeerConnection;
      try {
        pc = new RTCPeerConnection({
          iceServers: ICE_SERVERS,
          iceCandidatePoolSize: 1,
        });
      } catch {
        return;
      }

      const timeoutTimer = setTimeout(() => {
        cleanupNegotiation(peerId, msg.offerId);
      }, DIRECT_NEGOTIATION_TIMEOUT_MS);

      const neg: DirectNegotiation = {
        pc,
        offerId: msg.offerId,
        role: 'answerer',
        pendingIce: [],
        timeoutTimer,
        attached: false,
      };
      negotiations.set(peerId, neg);
      connectingSetRef.current.add(peerId);
      syncOnlineState();

      pc.ondatachannel = (event) => {
        attachDataChannel(pc, event.channel, entry, neg, false);
      };

      pc.onicecandidate = (event) => {
        if (!event.candidate || cancelled) return;
        const icePacket: PairSignalPacket = {
          type: 'ice',
          sessionId: localSessionId,
          deviceId: identityRef.current.deviceId,
          offerId: msg.offerId,
          candidate: event.candidate.toJSON(),
          ts: Date.now(),
        };
        sendEncrypted(entry.partnerSignalTopic, entry.aesKey, icePacket, false);
      };

      try {
        await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        if (cancelled || pc.signalingState === 'closed') return;

        for (const cand of neg.pendingIce) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(cand));
          } catch {
            // Ignore late/invalid candidate
          }
        }
        neg.pendingIce = [];

        const answer = await pc.createAnswer();
        if (cancelled || negotiations.get(peerId) !== neg) return;
        await pc.setLocalDescription(answer);
        await waitForIceGathering(pc, 1000);
        if (cancelled || negotiations.get(peerId) !== neg || !pc.localDescription) return;

        const answerPacket: PairSignalPacket = {
          type: 'answer',
          sessionId: localSessionId,
          deviceId: identityRef.current.deviceId,
          transportId: transportPeerIdRef.current.startsWith('2cdrop-')
            ? transportPeerIdRef.current
            : undefined,
          deviceName: identityRef.current.deviceName,
          deviceType: identityRef.current.deviceType,
          offerId: msg.offerId,
          sdp: pc.localDescription.toJSON(),
          ts: Date.now(),
        };
        sendEncrypted(entry.partnerSignalTopic, entry.aesKey, answerPacket, false);
      } catch {
        cleanupNegotiation(peerId, msg.offerId);
      }
    };

    const handlePartnerMessage = (entry: PairChannelEntry, msg: PairSignalPacket) => {
      if (cancelled || msg.deviceId !== entry.device.peerId) return;
      const ageMs = Date.now() - (Number(msg.ts) || 0);
      if (ageMs > MQTT_PRESENCE_MAX_AGE_MS || ageMs < -5 * 60 * 1000) {
        return;
      }

      if (msg.transportId && msg.transportId.startsWith('2cdrop-')) {
        liveTransportIdsRef.current.set(entry.device.peerId, msg.transportId);
      }

      if (msg.type === 'bye') {
        if (msg.transportId && liveTransportIdsRef.current.get(entry.device.peerId) === msg.transportId) {
          liveTransportIdsRef.current.delete(entry.device.peerId);
        }
        return;
      }

      if (msg.type === 'online' || msg.type === 'ping') {
        const partnerReloaded =
          Boolean(entry.lastPartnerSessionId) && entry.lastPartnerSessionId !== msg.sessionId;
        entry.lastPartnerSessionId = msg.sessionId;

        if (msg.type === 'ping') {
          // Always announce ourselves back on our own retained /p topic for non-iOS auto-reconnect peers
          if (shouldAutoReconnectPeer(entry.device.peerId)) {
            publishPresence('online', entry.device, true);
          }
        }

        if (
          shouldAutoReconnectPeer(entry.device.peerId) &&
          !manualDisconnectRef.current.has(entry.device.peerId) &&
          (!hasHealthySlot(entry.device.peerId) || partnerReloaded)
        ) {
          scheduleDirectAttempt(entry, partnerReloaded);
          if (msg.transportId && msg.transportId.startsWith('2cdrop-')) {
            dialPairedPeerRef.current(entry.device.peerId, {
              resetBackoff: true,
              forceRestart: false,
              extraHintId: msg.transportId,
            });
          }
        }
        return;
      }

      if (msg.type === 'offer') {
        void handleIncomingOffer(entry, msg);
        return;
      }

      if (msg.type === 'answer' && msg.sdp && msg.offerId) {
        const neg = negotiations.get(entry.device.peerId);
        if (!neg || neg.role !== 'offerer' || neg.offerId !== msg.offerId) return;
        if (neg.pc.signalingState !== 'have-local-offer') return;
        void neg.pc
          .setRemoteDescription(new RTCSessionDescription(msg.sdp))
          .then(async () => {
            for (const cand of neg.pendingIce) {
              try {
                await neg.pc.addIceCandidate(new RTCIceCandidate(cand));
              } catch {
                // Ignore
              }
            }
            neg.pendingIce = [];
          })
          .catch(() => {
            cleanupNegotiation(entry.device.peerId, msg.offerId);
          });
        return;
      }

      if (msg.type === 'ice' && msg.candidate && msg.offerId) {
        const neg = negotiations.get(entry.device.peerId);
        if (!neg || neg.offerId !== msg.offerId || neg.pc.signalingState === 'closed') return;
        if (neg.pc.remoteDescription) {
          void neg.pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {
            // Ignore
          });
        } else {
          neg.pendingIce.push(msg.candidate);
        }
      }
    };

    const triggerDirectReconnect = (peerId: string) => {
      const entry = channelMap.get(peerId);
      if (!entry) return;
      manualDisconnectRef.current.delete(peerId);
      client.ensureConnected();
      publishPresence('online', entry.device, true);
      void startDirectOffer(entry, true);
    };

    publishPairPresenceRef.current = publishPresence;
    sendSyncByeRef.current = sendSyncBye;
    triggerDirectReconnectRef.current = triggerDirectReconnect;

    const setupChannels = async () => {
      const myId = identityRef.current.deviceId;
      for (const device of activePaired) {
        const cryptoInfo = await getPairChannelCrypto(device.trustToken);
        if (cancelled || !cryptoInfo) continue;

        const entry: PairChannelEntry = {
          device,
          myPresenceTopic: `${cryptoInfo.topic}/${myId}/p`,
          partnerPresenceTopic: `${cryptoInfo.topic}/${device.peerId}/p`,
          mySignalTopic: `${cryptoInfo.topic}/${myId}/s`,
          partnerSignalTopic: `${cryptoInfo.topic}/${device.peerId}/s`,
          aesKey: cryptoInfo.aesKey,
          lastPartnerSessionId: null,
          cachedBye: null,
        };
        channelMap.set(device.peerId, entry);
        void prepareByePacket(entry);

        const onRaw = (_topic: string, encoded: string) => {
          if (cancelled) return;
          void decryptSignalPayload<PairSignalPacket>(entry.aesKey, encoded).then((msg) => {
            if (msg) handlePartnerMessage(entry, msg);
          });
        };

        unsubs.push(client.subscribe(entry.partnerPresenceTopic, onRaw));
        unsubs.push(client.subscribe(entry.mySignalTopic, onRaw));
      }

      if (!cancelled && client.isConnected()) {
        publishPresence('online', undefined, true);
        publishPresence('who', undefined, false);
      }
    };

    void setupChannels();

    const unsubStatus = client.onStatusChange((connected) => {
      if (connected && !cancelled) {
        publishPresence('online', undefined, true);
        publishPresence('who', undefined, false);
      }
    });

    const pollTimer = setInterval(() => {
      if (cancelled || document.visibilityState !== 'visible') return;
      const hasOfflineAutoPeer = pairedDevicesRef.current.some(
        (d) =>
          shouldAutoReconnectPeer(d.peerId) &&
          !hasHealthySlot(d.peerId) &&
          !manualDisconnectRef.current.has(d.peerId)
      );
      if (!hasOfflineAutoPeer) return;
      client.ensureConnected();
      publishPresence('online', undefined, true);
      channelMap.forEach((entry) => {
        if (
          shouldAutoReconnectPeer(entry.device.peerId) &&
          !hasHealthySlot(entry.device.peerId) &&
          !manualDisconnectRef.current.has(entry.device.peerId)
        ) {
          scheduleDirectAttempt(entry, false);
        }
      });
    }, MQTT_RENDEZVOUS_POLL_MS);

    return () => {
      cancelled = true;
      clearInterval(pollTimer);
      unsubStatus();
      unsubs.forEach((fn) => fn());
      fallbackOfferTimers.forEach((t) => clearTimeout(t));
      fallbackOfferTimers.clear();
      negotiations.forEach((neg) => {
        clearTimeout(neg.timeoutTimer);
        if (!neg.attached) {
          try {
            neg.pc.close();
          } catch {
            // Ignore
          }
        }
      });
      negotiations.clear();
      publishPairPresenceRef.current = () => {};
      sendSyncByeRef.current = () => {};
      triggerDirectReconnectRef.current = () => {};
    };
  }, [pairedRendezvousKey, shouldAutoReconnectPeer, syncOnlineState]);

  const startAddDevicePairing = useCallback(() => {
    clearPairingSession();
    const pin = generatePairingPin();
    const expiresAt = Date.now() + PAIRING_PIN_TTL_MS;
    const qrUrl = buildPairUrl(
      identityRef.current.deviceId,
      pin,
      usingFallbackTransportRef.current ? transportPeerIdRef.current : undefined
    );
    const session: PairingPinSession = { pin, expiresAt, qrUrl };
    setPairingSession(session);
    pairingSessionRef.current = session;

    // Auto-renew the QR PIN seamlessly while the QR modal/card stays open so a scanning
    // phone never hits an expired PIN error.
    pairPinExpiryTimerRef.current = setTimeout(() => {
      if (mountedRef.current && pairingSessionRef.current?.pin === pin) {
        startAddDevicePairing();
      }
    }, PAIRING_PIN_TTL_MS);
  }, [clearPairingSession]);

  const approvePendingAuth = useCallback(() => {
    if (!pendingAuthPrompt) return;
    const slot = pendingAuthSlotsRef.current.get(pendingAuthPrompt.slotKey);
    pendingAuthSlotsRef.current.delete(pendingAuthPrompt.slotKey);
    setPendingAuthPrompt(null);
    if (!slot || !slot.conn.open) return;

    // Issue a persistent trustToken so Wi-Fi/LAN & manual connections are remembered
    // and auto-reconnect silently on future visits just like QR-paired devices.
    const trustToken = generateTrustToken();
    const remoteId = pendingAuthPrompt.deviceId || slot.remoteId;
    const remoteName = pendingAuthPrompt.deviceName || 'Thiết bị đã ghép đôi';
    const remoteType: 'desktop' | 'mobile' =
      pendingAuthPrompt.deviceType === 'mobile' ? 'mobile' : 'desktop';

    slot.remoteId = remoteId;

    persistPairedList({
      peerId: remoteId,
      name: remoteName,
      deviceType: remoteType,
      trustToken,
      autoAccept: true,
      lastConnected: Date.now(),
      source: 'lan',
      lastTransportId: slot.conn.peer || remoteId,
      ...(isIosDeviceName(remoteName) ? { isIos: true } : {}),
    });

    sendControl(slot.conn, {
      type: 'AUTH_OK',
      deviceId: identityRef.current.deviceId,
      deviceName: identityRef.current.deviceName,
      deviceType: identityRef.current.deviceType,
      trustToken,
      source: 'lan',
      isIos: Boolean(identityRef.current.isIos || isIosDevice()),
    });
    markSlotAuthenticated(slot, remoteName, remoteType);
    activePeerIdRef.current = remoteId;
    setActivePeerId(remoteId);
    syncOnlineState();
    const isEphemeral = isIosDevice() || isIosDeviceName(remoteName);
    onNotifyRef.current(
      isEphemeral
        ? `Đã kết nối với ${remoteName} (sẽ không lưu sau khi ngắt)`
        : `Đã chấp nhận & ghi nhớ thiết bị ${remoteName}`,
      'success'
    );
  }, [markSlotAuthenticated, pendingAuthPrompt, persistPairedList, sendControl, syncOnlineState]);

  const rejectPendingAuth = useCallback(() => {
    if (!pendingAuthPrompt) return;
    const slot = pendingAuthSlotsRef.current.get(pendingAuthPrompt.slotKey);
    pendingAuthSlotsRef.current.delete(pendingAuthPrompt.slotKey);
    setPendingAuthPrompt(null);
    if (!slot) return;

    sendControl(slot.conn, {
      type: 'AUTH_FAIL',
      reason: 'Thiết bị đối tác đã từ chối kết nối chưa xác thực.',
    });
    try {
      slot.conn.close();
    } catch {
      // Ignore
    }
  }, [pendingAuthPrompt, sendControl]);

  const updateDeviceName = useCallback((nextName: string) => {
    const updated = saveIdentity({
      ...identityRef.current,
      deviceName: nextName,
    });
    setIdentity(updated);
    identityRef.current = updated;
  }, []);

  const selectActivePeer = useCallback(
    (peerId: string) => {
      const slot = peerSlotsRef.current.get(peerId);
      if (slot && slot.authenticated && slot.conn.open) {
        activePeerIdRef.current = peerId;
        setActivePeerId(peerId);
        syncOnlineState();
      } else {
        dialPairedPeer(peerId, { resetBackoff: true, forceRestart: true });
      }
    },
    [dialPairedPeer, syncOnlineState]
  );

  const removePaired = useCallback(
    (peerId: string) => {
      manualDisconnectRef.current.add(peerId);
      clearReconnectTimer(peerId);
      cancelProbesForPeer(peerId);
      connectingSetRef.current.delete(peerId);
      liveTransportIdsRef.current.delete(peerId);
      const slot = peerSlotsRef.current.get(peerId);
      if (slot) {
        slot.cancelledProbe = true;
        stopSlotTimers(slot);
        try {
          slot.conn.close();
        } catch {
          // Ignore
        }
        peerSlotsRef.current.delete(peerId);
      }
      setPairedDevices((prev) => {
        const next = removePairedDevice(prev, peerId);
        pairedDevicesRef.current = next;
        return next;
      });
      syncOnlineState();
      onNotifyRef.current('Đã hủy ghép đôi thiết bị', 'info');
    },
    [cancelProbesForPeer, clearReconnectTimer, stopSlotTimers, syncOnlineState]
  );

  const disconnectCurrent = useCallback(() => {
    const currentId = activePeerIdRef.current;
    if (currentId) {
      manualDisconnectRef.current.add(currentId);
      clearReconnectTimer(currentId);
      cancelProbesForPeer(currentId);
      connectingSetRef.current.delete(currentId);
      const slot = peerSlotsRef.current.get(currentId);
      const slotName = slot?.deviceName;
      if (slot) {
        slot.cancelledProbe = true;
        stopSlotTimers(slot);
        try {
          slot.conn.close();
        } catch {
          // Ignore
        }
        peerSlotsRef.current.delete(currentId);
      }
      evictIfEphemeralIosPeer(currentId, slotName);
    }
    syncOnlineState();
  }, [cancelProbesForPeer, clearReconnectTimer, evictIfEphemeralIosPeer, stopSlotTimers, syncOnlineState]);

  const regenerateRoom = useCallback(() => {
    idCollisionRetriesRef.current = 0;
    initPersistentPeer();
    onNotifyRef.current('Đã làm mới kết nối thiết bị', 'info');
  }, [initPersistentPeer]);

  const acceptIncomingFile = useCallback(
    (id: string) => {
      setIncomingFilePrompts((prev) => prev.filter((p) => p.id !== id));
      const buf = incomingRef.current.get(id);
      if (!buf) return;
      buf.awaitingConsent = false;

      if (buf.completedData) {
        const { blobUrl, avgSpeed } = buf.completedData;
        incomingRef.current.delete(id);
        updateFileActivity(buf.id, {
          status: 'completed',
          progress: 100,
          bytesTransferred: buf.size,
          speedBps: avgSpeed,
          etaSeconds: 0,
          completedAt: Date.now(),
          blobUrl,
          errorMessage: undefined,
        });
        onNotifyRef.current(`Đã nhận ${buf.name} từ ${buf.senderName}`, 'success');
        onTransferCompletedRef.current?.({
          fileName: buf.name,
          direction: 'receive',
          size: buf.size,
          mimeType: buf.mimeType,
          isZip: buf.isZip,
          fileCount: buf.fileCount,
          roomId: identityRef.current.deviceId,
          peerDeviceName: buf.senderName,
        });
        triggerFileDownload(blobUrl, buf.name);
      } else {
        updateFileActivity(buf.id, {
          status: 'transferring',
          errorMessage: undefined,
        });
      }
    },
    [updateFileActivity]
  );

  const rejectIncomingFile = useCallback(
    (id: string) => {
      setIncomingFilePrompts((prev) => prev.filter((p) => p.id !== id));
      cancelledIdsRef.current.add(id);
      const buf = incomingRef.current.get(id);
      if (buf) {
        if (buf.completedData?.blobUrl) {
          URL.revokeObjectURL(buf.completedData.blobUrl);
          blobUrlsRef.current = blobUrlsRef.current.filter((u) => u !== buf.completedData!.blobUrl);
        }
        sendControl(getConnectionForPeer(buf.peerId), { type: 'file-cancel', id });
        incomingRef.current.delete(id);
      }
      updateFileActivity(id, {
        status: 'cancelled',
        speedBps: 0,
        etaSeconds: null,
        errorMessage: 'Bạn đã từ chối nhận tệp',
      });
    },
    [getConnectionForPeer, sendControl, updateFileActivity]
  );

  const renamePairedDevice = useCallback((peerId: string, nextName: string) => {
    const cleaned = nextName.trim().slice(0, 40);
    if (!cleaned) return;
    setPairedDevices((prev) => {
      const target = prev.find((d) => d.peerId === peerId);
      if (!target) return prev;
      const updated = upsertPairedDevice(prev, { ...target, name: cleaned });
      pairedDevicesRef.current = updated;
      return updated;
    });
    const slot = peerSlotsRef.current.get(peerId);
    if (slot) {
      slot.deviceName = cleaned;
      if (activePeerIdRef.current === peerId) {
        setRemoteDeviceName(cleaned);
      }
    }
    onNotifyRef.current(`Đã đổi tên thành "${cleaned}"`, 'success');
  }, []);

  const togglePairedAutoAccept = useCallback((peerId: string) => {
    setPairedDevices((prev) => {
      const target = prev.find((d) => d.peerId === peerId);
      if (!target) return prev;
      const nextVal = !target.autoAccept;
      const updated = upsertPairedDevice(prev, { ...target, autoAccept: nextVal });
      pairedDevicesRef.current = updated;
      onNotifyRef.current(
        nextVal
          ? `Đã bật tự động nhận file từ ${target.name}`
          : `Đã tắt tự động nhận file từ ${target.name}`,
        'info'
      );
      return updated;
    });
  }, []);

  const processSendQueue = useCallback(async () => {
    if (processingQueueRef.current) return;
    processingQueueRef.current = true;
    setIsSending(true);

    try {
      while (sendQueueRef.current.length > 0) {
        const job = sendQueueRef.current.shift()!;
        const conn = getConnectionForPeer(job.targetPeerId);
        const targetLabel =
          (job.targetPeerId &&
            (peerSlotsRef.current.get(job.targetPeerId)?.deviceName ||
              pairedDevicesRef.current.find((d) => d.peerId === job.targetPeerId)?.name)) ||
          remoteDeviceNameRef.current ||
          'Thiết bị đối tác';

        if (!conn || !conn.open) {
          updateFileActivity(job.id, {
            status: 'error',
            speedBps: 0,
            etaSeconds: null,
            errorMessage: 'Thiết bị nhận đang ngoại tuyến',
          });
          continue;
        }

        if (cancelledIdsRef.current.has(job.id)) {
          cancelledIdsRef.current.delete(job.id);
          updateFileActivity(job.id, {
            status: 'cancelled',
            speedBps: 0,
            etaSeconds: null,
          });
          continue;
        }

        const totalSize = job.file.size;
        const totalChunks = totalSize === 0 ? 0 : Math.ceil(totalSize / CHUNK_SIZE);
        const startedAt = Date.now();

        updateFileActivity(job.id, {
          status: 'transferring',
          startedAt,
          progress: totalSize === 0 ? 100 : 0,
        });

        const startedOk = sendControl(conn, {
          type: 'file-start',
          id: job.id,
          name: job.file.name,
          size: totalSize,
          mimeType: job.file.type || 'application/octet-stream',
          isZip: job.isZip,
          fileCount: job.fileCount,
          totalChunks,
          chunkSize: CHUNK_SIZE,
        });

        if (!startedOk) {
          updateFileActivity(job.id, {
            status: 'error',
            errorMessage: 'Không thể bắt đầu truyền file',
          });
          continue;
        }

        let bytesSent = 0;
        let lastSampleTime = startedAt;
        let lastSampleBytes = 0;
        let smoothedSpeed = 0;
        let lastUiUpdate = 0;
        let aborted = false;

        try {
          for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
            if (!conn.open || cancelledIdsRef.current.has(job.id)) {
              aborted = true;
              break;
            }

            const start = chunkIndex * CHUNK_SIZE;
            const end = Math.min(totalSize, start + CHUNK_SIZE);
            const sliceBuffer = await job.file.slice(start, end).arrayBuffer();

            await waitForBufferDrain(conn, () => !conn.open || cancelledIdsRef.current.has(job.id));

            if (!conn.open || cancelledIdsRef.current.has(job.id)) {
              aborted = true;
              break;
            }

            const packet = encodeChunkPacket(job.id, chunkIndex, sliceBuffer);
            conn.send(packet);
            bytesSent += sliceBuffer.byteLength;

            const now = Date.now();
            const dt = (now - lastSampleTime) / 1000;
            if (dt >= 0.25) {
              const instantSpeed = (bytesSent - lastSampleBytes) / dt;
              smoothedSpeed =
                smoothedSpeed === 0 ? instantSpeed : smoothedSpeed * 0.65 + instantSpeed * 0.35;
              lastSampleTime = now;
              lastSampleBytes = bytesSent;
            }

            if (now - lastUiUpdate >= UI_UPDATE_INTERVAL_MS || bytesSent >= totalSize) {
              lastUiUpdate = now;
              const progress = totalSize > 0 ? Math.min(99.9, (bytesSent / totalSize) * 100) : 100;
              const remaining = Math.max(0, totalSize - bytesSent);
              const eta = smoothedSpeed > 0 ? remaining / smoothedSpeed : null;
              updateFileActivity(job.id, {
                status: 'transferring',
                progress,
                bytesTransferred: bytesSent,
                speedBps: smoothedSpeed,
                etaSeconds: eta,
              });
            }
          }
        } catch (err) {
          aborted = true;
          updateFileActivity(job.id, {
            status: 'error',
            speedBps: 0,
            etaSeconds: null,
            errorMessage: err instanceof Error ? err.message : 'Lỗi đọc/gửi dữ liệu',
          });
          continue;
        }

        if (aborted) {
          if (cancelledIdsRef.current.has(job.id)) {
            cancelledIdsRef.current.delete(job.id);
            sendControl(conn, { type: 'file-cancel', id: job.id });
            updateFileActivity(job.id, {
              status: 'cancelled',
              speedBps: 0,
              etaSeconds: null,
            });
          } else {
            updateFileActivity(job.id, {
              status: 'error',
              speedBps: 0,
              etaSeconds: null,
              errorMessage: 'Kết nối bị ngắt trong lúc gửi',
            });
          }
          continue;
        }

        await waitForBufferDrain(conn, () => !conn.open);
        sendControl(conn, { type: 'file-end', id: job.id });

        const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
        const avgSpeed = totalSize / elapsedSec;

        updateFileActivity(job.id, {
          status: 'completed',
          progress: 100,
          bytesTransferred: totalSize,
          speedBps: avgSpeed,
          etaSeconds: 0,
          completedAt: Date.now(),
        });

        onNotifyRef.current(`Đã gửi ${job.file.name} tới ${targetLabel}`, 'success');

        onTransferCompletedRef.current?.({
          fileName: job.file.name,
          direction: 'send',
          size: totalSize,
          mimeType: job.file.type || 'application/octet-stream',
          isZip: job.isZip,
          fileCount: job.fileCount,
          roomId: identityRef.current.deviceId,
          peerDeviceName: targetLabel,
        });
      }
    } finally {
      processingQueueRef.current = false;
      setIsSending(false);
    }
  }, [getConnectionForPeer, sendControl, updateFileActivity]);

  const sendFilesToPeer = useCallback(
    (
      targetPeerId: string | null | undefined,
      files: Array<{ file: File; isZip?: boolean; fileCount?: number }>
    ) => {
      const resolvedPeerId = targetPeerId || activePeerIdRef.current;
      const conn = getConnectionForPeer(resolvedPeerId);
      if (!conn || !conn.open || !resolvedPeerId) {
        return false;
      }

      if (files.length === 0) return false;

      const now = Date.now();
      for (const entry of files) {
        const id = createTransferId();
        const isZip = Boolean(entry.isZip);
        const fileCount = entry.fileCount ?? 1;

        const fileItem: FileTransferItem = {
          kind: 'file',
          id,
          direction: 'send',
          name: entry.file.name,
          size: entry.file.size,
          mimeType: entry.file.type || 'application/octet-stream',
          isZip,
          fileCount,
          status: 'queued',
          progress: 0,
          bytesTransferred: 0,
          speedBps: 0,
          etaSeconds: null,
          startedAt: now,
        };

        prependActivity(fileItem);
        sendQueueRef.current.push({
          id,
          targetPeerId: resolvedPeerId,
          file: entry.file,
          isZip,
          fileCount,
        });
      }

      void processSendQueue();
      return true;
    },
    [getConnectionForPeer, prependActivity, processSendQueue]
  );

  const sendFiles = useCallback(
    (files: Array<{ file: File; isZip?: boolean; fileCount?: number }>) => {
      const ok = sendFilesToPeer(activePeerIdRef.current, files);
      if (!ok && files.length > 0) {
        onNotifyRef.current('Hãy kết nối hai thiết bị trước khi gửi tệp.', 'error');
      }
      return ok;
    },
    [sendFilesToPeer]
  );

  const sendTextToPeer = useCallback(
    (targetPeerId: string | null | undefined, rawContent: string) => {
      const content = rawContent.trim();
      if (!content) return false;

      const resolvedPeerId = targetPeerId || activePeerIdRef.current;
      const conn = getConnectionForPeer(resolvedPeerId);
      if (!conn || !conn.open || !resolvedPeerId) {
        return false;
      }

      const id = createTransferId();
      const timestamp = Date.now();
      const ok = sendControl(conn, {
        type: 'text',
        id,
        content,
        timestamp,
      });

      if (!ok) {
        onNotifyRef.current('Không thể gửi tin nhắn. Kiểm tra kết nối.', 'error');
        return false;
      }

      const textItem: TextMessageItem = {
        kind: 'text',
        id,
        direction: 'send',
        content,
        timestamp,
      };
      prependActivity(textItem);
      return true;
    },
    [getConnectionForPeer, prependActivity, sendControl]
  );

  const sendTextMessage = useCallback(
    (rawContent: string) => {
      const ok = sendTextToPeer(activePeerIdRef.current, rawContent);
      if (!ok && rawContent.trim()) {
        onNotifyRef.current('Hãy kết nối hai thiết bị trước khi gửi tin nhắn.', 'error');
      }
      return ok;
    },
    [sendTextToPeer]
  );

  const cancelTransfer = useCallback(
    (id: string) => {
      cancelledIdsRef.current.add(id);
      sendQueueRef.current = sendQueueRef.current.filter((job) => job.id !== id);
      incomingRef.current.delete(id);
      sendControl(getActiveConnection(), { type: 'file-cancel', id });
      updateFileActivity(id, {
        status: 'cancelled',
        speedBps: 0,
        etaSeconds: null,
        errorMessage: 'Đã hủy',
      });
    },
    [getActiveConnection, sendControl, updateFileActivity]
  );

  const clearHistory = useCallback(() => {
    setActivities((prev) => {
      const active = prev.filter(
        (item) =>
          item.kind === 'file' && (item.status === 'queued' || item.status === 'transferring')
      );
      const removed = prev.filter((item) => !active.includes(item));
      for (const item of removed) {
        if (item.kind === 'file' && item.blobUrl) {
          URL.revokeObjectURL(item.blobUrl);
          blobUrlsRef.current = blobUrlsRef.current.filter((u) => u !== item.blobUrl);
        }
      }
      return active;
    });
  }, []);

  const wipeAllSession = useCallback(() => {
    blobUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    blobUrlsRef.current = [];
    incomingRef.current.clear();
    sendQueueRef.current = [];
    setActivities([]);
  }, []);

  const shareUrl = pairingSession?.qrUrl || (typeof window !== 'undefined'
    ? `${window.location.origin}/?room=${encodeURIComponent(identity.deviceId)}`
    : '');

  return {
    identity,
    dialPeerId,
    updateDeviceName,
    roomId: identity.deviceId,
    shareUrl,
    isHostMode: true,
    connectionState,
    remoteDeviceName,
    errorMessage,
    activities,
    isSending,
    pairedDevices,
    onlinePeerIds,
    connectingPeerIds,
    activePeerId,
    pairingSession,
    pendingAuthPrompt: pendingAuthPrompt
      ? {
          deviceId: pendingAuthPrompt.deviceId,
          deviceName: pendingAuthPrompt.deviceName,
          deviceType: pendingAuthPrompt.deviceType,
          reason: pendingAuthPrompt.reason,
        }
      : null,
    incomingFilePrompt: incomingFilePrompts[0] ?? null,
    acceptIncomingFile,
    rejectIncomingFile,
    duplicateTabWarning,
    dismissDuplicateTabWarning: () => setDuplicateTabWarning(false),
    startAddDevicePairing,
    cancelAddDevicePairing: clearPairingSession,
    pairWithQrPayload,
    approvePendingAuth,
    rejectPendingAuth,
    selectActivePeer,
    renamePairedDevice,
    togglePairedAutoAccept,
    removePaired,
    reconnectPeerNow: (peerId: string) => {
      triggerDirectReconnectRef.current(peerId);
      dialPairedPeer(peerId, { resetBackoff: true, forceRestart: true });
    },
    notifyPairedPeerSighting,
    connectToRoom,
    disconnectCurrent,
    regenerateRoom,
    sendFiles,
    sendFilesToPeer,
    sendTextMessage,
    sendTextToPeer,
    cancelTransfer,
    clearHistory,
    wipeAllSession,
  };
}
