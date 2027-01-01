import { useCallback, useEffect, useRef, useState } from 'react';
import type { IncomingPairRequest, LanPeer } from '../types/transfer';
import { detectDeviceName, detectDeviceType } from '../utils/format';
import {
  gatherNetworkHintsProgressive,
  hashNetworkToken,
} from '../utils/networkHints';
import { getSharedMqttSignal } from '../utils/mqttSignal';
import { P2pLanLobby } from '../utils/p2pLanLobby';

export type DiscoveryStatus = 'connecting' | 'ready' | 'unavailable';
export type DiscoveryTransport =
  | 'ws+mqtt'
  | 'http+mqtt'
  | 'mqtt'
  | 'ws+p2p'
  | 'http+p2p'
  | 'ws'
  | 'http'
  | 'p2p'
  | 'none';

interface UseLanDiscoveryOptions {
  roomId: string;
  canonicalDeviceId?: string;
  isConnected: boolean;
  onIncomingPairRequest?: (req: IncomingPairRequest) => void;
}

const HTTP_POLL_INTERVAL_MS = 3500;
const MQTT_ANNOUNCE_INTERVAL_MS = 10000;
const MQTT_PEER_STALE_MS = 30000;
const P2P_FALLBACK_DELAY_MS = 3500;
const DEVICE_NAME_STORAGE_KEY = 'tfnb-device-name';

interface MqttLanRecord extends LanPeer {
  lastSeen: number;
}

interface MqttLanMessage {
  type?: string;
  id?: string;
  roomId?: string;
  deviceId?: string;
  transportId?: string;
  deviceName?: string;
  deviceType?: string;
  isAvailable?: boolean;
  reply?: boolean;
  targetId?: string;
  fromId?: string;
  fromName?: string;
  fromType?: string;
}

function sanitizeLanDeviceId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (/^2cdrop-[A-Za-z0-9_-]{6,36}$/.test(trimmed)) return trimmed;
  const cleaned = trimmed.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (cleaned.length < 4 || cleaned.length > 12) return '';
  return cleaned;
}

function sanitizeLanDeviceType(raw: unknown): 'mobile' | 'tablet' | 'desktop' {
  return raw === 'mobile' || raw === 'tablet' || raw === 'desktop' ? raw : 'desktop';
}

export function useLanDiscovery({
  roomId,
  canonicalDeviceId,
  isConnected,
  onIncomingPairRequest,
}: UseLanDiscoveryOptions) {
  const [serverStatus, setServerStatus] = useState<DiscoveryStatus>('connecting');
  const [serverTransport, setServerTransport] = useState<'ws' | 'http' | 'none'>('none');
  const [mqttStatus, setMqttStatus] = useState<DiscoveryStatus>('connecting');
  const [p2pStatus, setP2pStatus] = useState<DiscoveryStatus>('unavailable');
  const [serverPeers, setServerPeers] = useState<LanPeer[]>([]);
  const [mqttPeers, setMqttPeers] = useState<LanPeer[]>([]);
  const [p2pPeers, setP2pPeers] = useState<LanPeer[]>([]);
  const [networkCodes, setNetworkCodes] = useState<string[]>([]);
  const [deviceName, setDeviceNameState] = useState<string>(() => {
    try {
      const saved = localStorage.getItem(DEVICE_NAME_STORAGE_KEY);
      if (saved && saved.trim().length > 0) return saved.trim().slice(0, 40);
    } catch {
      // Ignore
    }
    return detectDeviceName();
  });

  const wsRef = useRef<WebSocket | null>(null);
  const selfIdRef = useRef<string>('');
  const lanSelfIdRef = useRef<string>(
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `lan-${Math.random().toString(36).slice(2, 12)}`
  );
  const mqttPeersMapRef = useRef<Map<string, MqttLanRecord>>(new Map());
  const mqttTopicsRef = useRef<string[]>([]);
  const mqttUnsubsRef = useRef<Array<() => void>>([]);
  const mqttConnectedRef = useRef(false);
  const hashesRef = useRef<string[]>([]);
  const lobbyRef = useRef<P2pLanLobby | null>(null);
  const p2pFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const serverPeersRef = useRef<LanPeer[]>([]);
  const mqttPeersRef = useRef<LanPeer[]>([]);
  const p2pPeersRef = useRef<LanPeer[]>([]);
  const stunHintsRef = useRef<string[]>([]);
  const lastHashKeyRef = useRef<string>('');
  const lobbyGenRef = useRef<number>(0);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const modeRef = useRef<'ws' | 'http' | 'none'>('none');
  const retryCountRef = useRef(0);
  const unmountedRef = useRef(false);
  const roomIdRef = useRef(roomId);
  const canonicalIdRef = useRef(canonicalDeviceId || roomId);
  const isAvailableRef = useRef(!isConnected);
  const deviceNameRef = useRef(deviceName);
  const deviceTypeRef = useRef(detectDeviceType());
  const onRequestRef = useRef(onIncomingPairRequest);

  useEffect(() => {
    roomIdRef.current = roomId;
  }, [roomId]);

  useEffect(() => {
    canonicalIdRef.current = canonicalDeviceId || roomId;
  }, [canonicalDeviceId, roomId]);

  useEffect(() => {
    isAvailableRef.current = !isConnected;
  }, [isConnected]);

  useEffect(() => {
    deviceNameRef.current = deviceName;
  }, [deviceName]);

  useEffect(() => {
    onRequestRef.current = onIncomingPairRequest;
  }, [onIncomingPairRequest]);

  useEffect(() => {
    serverPeersRef.current = serverPeers;
  }, [serverPeers]);

  useEffect(() => {
    mqttPeersRef.current = mqttPeers;
  }, [mqttPeers]);

  useEffect(() => {
    p2pPeersRef.current = p2pPeers;
  }, [p2pPeers]);

  const emitMqttPeers = useCallback(() => {
    const now = Date.now();
    const list: LanPeer[] = [];
    mqttPeersMapRef.current.forEach((rec, key) => {
      if (now - rec.lastSeen > MQTT_PEER_STALE_MS) {
        mqttPeersMapRef.current.delete(key);
        return;
      }
      list.push({
        id: rec.id,
        roomId: rec.roomId,
        deviceId: rec.deviceId,
        transportId: rec.transportId,
        deviceName: rec.deviceName,
        deviceType: rec.deviceType,
        isAvailable: rec.isAvailable,
      });
    });
    setMqttPeers(list);
  }, []);

  const buildMqttAnnouncePayload = useCallback(
    (wantReply: boolean): string =>
      JSON.stringify({
        type: 'announce',
        id: lanSelfIdRef.current,
        roomId: roomIdRef.current,
        deviceId: canonicalIdRef.current || roomIdRef.current,
        transportId: roomIdRef.current,
        deviceName: deviceNameRef.current,
        deviceType: deviceTypeRef.current,
        isAvailable: isAvailableRef.current,
        reply: wantReply,
      }),
    []
  );

  const publishMqttAnnounce = useCallback(
    (wantReply: boolean) => {
      const client = getSharedMqttSignal();
      if (!client || !client.isConnected() || !roomIdRef.current) return;
      const payload = buildMqttAnnouncePayload(wantReply);
      for (const topic of mqttTopicsRef.current) {
        client.publish(topic, payload, false);
      }
    },
    [buildMqttAnnouncePayload]
  );

  const publishMqttBye = useCallback(() => {
    const client = getSharedMqttSignal();
    if (!client || !client.isConnected()) return;
    const payload = JSON.stringify({
      type: 'bye',
      id: lanSelfIdRef.current,
      deviceId: canonicalIdRef.current || roomIdRef.current,
    });
    for (const topic of mqttTopicsRef.current) {
      client.publish(topic, payload, false);
    }
  }, []);

  const getLobbyProfile = useCallback(
    () => ({
      selfId: lanSelfIdRef.current,
      roomId: roomIdRef.current,
      deviceId: canonicalIdRef.current || roomIdRef.current,
      transportId: roomIdRef.current,
      deviceName: deviceNameRef.current,
      deviceType: deviceTypeRef.current,
      isAvailable: isAvailableRef.current,
    }),
    []
  );

  const setDeviceName = useCallback((nextRaw: string) => {
    const cleaned = nextRaw.trim().slice(0, 40) || detectDeviceName();
    setDeviceNameState(cleaned);
    deviceNameRef.current = cleaned;
    try {
      localStorage.setItem(DEVICE_NAME_STORAGE_KEY, cleaned);
    } catch {
      // Ignore
    }
  }, []);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const teardownP2pLobby = useCallback(() => {
    if (p2pFallbackTimerRef.current) {
      clearTimeout(p2pFallbackTimerRef.current);
      p2pFallbackTimerRef.current = null;
    }
    if (lobbyRef.current) {
      lobbyGenRef.current += 1;
      lobbyRef.current.destroy();
      lobbyRef.current = null;
      setP2pPeers([]);
      setP2pStatus('unavailable');
    }
  }, []);

  const startP2pLobbyFallback = useCallback(
    (hashes: string[]) => {
      if (unmountedRef.current || mqttConnectedRef.current || hashes.length === 0) return;
      if (lobbyRef.current) {
        lobbyRef.current.refresh();
        return;
      }
      const myGen = (lobbyGenRef.current += 1);
      setP2pStatus('connecting');
      lobbyRef.current = new P2pLanLobby(hashes, getLobbyProfile, {
        onPeersChange: (peers) => {
          if (!unmountedRef.current && lobbyGenRef.current === myGen) {
            setP2pPeers(peers);
          }
        },
        onPairRequest: (req) => {
          if (!unmountedRef.current && lobbyGenRef.current === myGen) {
            onRequestRef.current?.(req);
          }
        },
        onReady: () => {
          if (!unmountedRef.current && lobbyGenRef.current === myGen) {
            setP2pStatus('ready');
          }
        },
        onUnavailable: () => {
          if (!unmountedRef.current && lobbyGenRef.current === myGen) {
            setP2pStatus('unavailable');
            setP2pPeers([]);
          }
        },
      });
    },
    [getLobbyProfile]
  );

  const sendWsAnnounce = useCallback(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (!roomIdRef.current) return;
    try {
      ws.send(
        JSON.stringify({
          type: 'announce',
          roomId: roomIdRef.current,
          deviceId: canonicalIdRef.current || roomIdRef.current,
          transportId: roomIdRef.current,
          deviceName: deviceNameRef.current,
          deviceType: deviceTypeRef.current,
          isAvailable: isAvailableRef.current,
          stunHints: stunHintsRef.current,
        })
      );
    } catch {
      // Ignore
    }
  }, []);

  const sendHttpAnnounce = useCallback(async (): Promise<boolean> => {
    if (!roomIdRef.current) return true;
    try {
      const res = await fetch('/api/discovery/announce', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          peerId: selfIdRef.current || undefined,
          roomId: roomIdRef.current,
          deviceId: canonicalIdRef.current || roomIdRef.current,
          transportId: roomIdRef.current,
          deviceName: deviceNameRef.current,
          deviceType: deviceTypeRef.current,
          isAvailable: isAvailableRef.current,
          stunHints: stunHintsRef.current,
        }),
      });
      if (!res.ok) return false;
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) return false;
      const data = (await res.json()) as {
        selfId?: string;
        peers?: LanPeer[];
        requests?: IncomingPairRequest[];
      };
      if (unmountedRef.current) return false;
      if (data.selfId) selfIdRef.current = data.selfId;
      if (Array.isArray(data.peers)) setServerPeers(data.peers);
      if (Array.isArray(data.requests)) {
        for (const req of data.requests) {
          onRequestRef.current?.(req);
        }
      }
      return true;
    } catch {
      return false;
    }
  }, []);

  const startHttpFallback = useCallback(async () => {
    if (unmountedRef.current) return;
    stopPolling();
    const ok = await sendHttpAnnounce();
    if (unmountedRef.current) return;

    if (!ok) {
      modeRef.current = 'none';
      setServerTransport('none');
      setServerStatus('unavailable');
      setServerPeers([]);
      return;
    }

    modeRef.current = 'http';
    setServerTransport('http');
    setServerStatus('ready');

    pollTimerRef.current = setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void sendHttpAnnounce();
    }, HTTP_POLL_INTERVAL_MS);
  }, [sendHttpAnnounce, stopPolling]);

  const connectWs = useCallback(() => {
    if (unmountedRef.current || typeof window === 'undefined') return;
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    stopPolling();

    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        // Ignore
      }
      wsRef.current = null;
    }

    setServerStatus('connecting');
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${protocol}//${window.location.host}/ws/discovery`;

    let opened = false;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      void startHttpFallback();
      return;
    }
    wsRef.current = ws;

    const handshakeTimeout = setTimeout(() => {
      if (!opened && wsRef.current === ws) {
        try {
          ws.close();
        } catch {
          // Ignore
        }
      }
    }, 2500);

    ws.onopen = () => {
      clearTimeout(handshakeTimeout);
      if (unmountedRef.current || wsRef.current !== ws) return;
      opened = true;
      retryCountRef.current = 0;
      modeRef.current = 'ws';
      setServerTransport('ws');
      setServerStatus('ready');
      sendWsAnnounce();
    };

    ws.onmessage = (event) => {
      if (unmountedRef.current || wsRef.current !== ws) return;
      try {
        const data = JSON.parse(String(event.data)) as Record<string, unknown>;
        if (data.type === 'welcome' && typeof data.selfId === 'string') {
          selfIdRef.current = data.selfId;
        } else if (data.type === 'presence:list' && Array.isArray(data.peers)) {
          if (typeof data.selfId === 'string') selfIdRef.current = data.selfId;
          setServerPeers(data.peers as LanPeer[]);
        } else if (data.type === 'pair:request' && typeof data.roomId === 'string') {
          onRequestRef.current?.({
            fromId: String(data.fromId || ''),
            fromName: String(data.fromName || 'Thiết bị cùng mạng'),
            fromType: sanitizeLanDeviceType(data.fromType),
            roomId: String(data.roomId),
            deviceId: typeof data.deviceId === 'string' ? data.deviceId : undefined,
            transportId: typeof data.transportId === 'string' ? data.transportId : undefined,
          });
        }
      } catch {
        // Ignore malformed message
      }
    };

    ws.onclose = () => {
      clearTimeout(handshakeTimeout);
      if (unmountedRef.current || wsRef.current !== ws) return;
      wsRef.current = null;

      if (!opened) {
        void startHttpFallback();
        return;
      }

      if (retryCountRef.current < 3) {
        retryCountRef.current += 1;
        reconnectTimerRef.current = setTimeout(() => {
          connectWs();
        }, 1500 * retryCountRef.current);
      } else {
        void startHttpFallback();
      }
    };

    ws.onerror = () => {
      // Handled in onclose
    };
  }, [sendWsAnnounce, startHttpFallback, stopPolling]);

  const applyMqttHashes = useCallback(
    (hashes: string[]) => {
      if (unmountedRef.current) return;
      const uniqueHashes = Array.from(new Set(hashes)).slice(0, 2);
      if (uniqueHashes.length === 0) return;

      const hashKey = uniqueHashes.join('|');
      if (hashKey === lastHashKeyRef.current && mqttUnsubsRef.current.length > 0) {
        publishMqttAnnounce(true);
        return;
      }
      lastHashKeyRef.current = hashKey;
      hashesRef.current = uniqueHashes;
      setNetworkCodes(uniqueHashes.map((h) => h.slice(0, 4).toUpperCase()));

      // Unsubscribe previous network topics before joining updated ones
      mqttUnsubsRef.current.forEach((unsub) => unsub());
      mqttUnsubsRef.current = [];
      mqttTopicsRef.current = uniqueHashes.map((h) => `2cdrop/v1/lan/${h}`);

      const client = getSharedMqttSignal();
      if (!client) {
        setMqttStatus('unavailable');
        startP2pLobbyFallback(uniqueHashes);
        return;
      }

      const handleTopicMessage = (topic: string, rawPayload: string) => {
        if (unmountedRef.current) return;
        let msg: MqttLanMessage;
        try {
          msg = JSON.parse(rawPayload) as MqttLanMessage;
        } catch {
          return;
        }
        if (!msg || typeof msg.type !== 'string') return;
        if (msg.id === lanSelfIdRef.current) return;

        const selfCanonical = (canonicalIdRef.current || roomIdRef.current).trim().toUpperCase();

        if (msg.type === 'bye') {
          const byeId = sanitizeLanDeviceId(msg.deviceId);
          if (byeId && mqttPeersMapRef.current.delete(byeId.toUpperCase())) {
            emitMqttPeers();
          }
          return;
        }

        if (msg.type === 'announce') {
          const peerRoom = sanitizeLanDeviceId(msg.roomId);
          if (!peerRoom) return;
          const peerCanonical = sanitizeLanDeviceId(msg.deviceId) || peerRoom;
          if (peerCanonical.toUpperCase() === selfCanonical) return;
          const peerTransport = sanitizeLanDeviceId(msg.transportId) || peerRoom;
          const key = peerCanonical.toUpperCase();
          const isNew = !mqttPeersMapRef.current.has(key);

          mqttPeersMapRef.current.set(key, {
            id: typeof msg.id === 'string' && msg.id.length >= 6 ? msg.id.slice(0, 64) : peerCanonical,
            roomId: peerRoom,
            deviceId: peerCanonical,
            transportId: peerTransport,
            deviceName:
              typeof msg.deviceName === 'string' && msg.deviceName.trim()
                ? msg.deviceName.trim().slice(0, 60)
                : 'Thiết bị nội bộ',
            deviceType: sanitizeLanDeviceType(msg.deviceType),
            isAvailable: msg.isAvailable !== false,
            lastSeen: Date.now(),
          });
          emitMqttPeers();

          // Reply immediately once so BOTH devices appear in < 400ms
          if (msg.reply || isNew) {
            client.publish(topic, buildMqttAnnouncePayload(false), false);
          }
          return;
        }

        if (msg.type === 'pair:request' && msg.targetId === lanSelfIdRef.current) {
          const peerRoom = sanitizeLanDeviceId(msg.roomId);
          if (!peerRoom) return;
          onRequestRef.current?.({
            fromId: typeof msg.fromId === 'string' ? msg.fromId : '',
            fromName:
              typeof msg.fromName === 'string' && msg.fromName.trim()
                ? msg.fromName.trim().slice(0, 60)
                : 'Thiết bị cùng mạng',
            fromType: sanitizeLanDeviceType(msg.fromType),
            roomId: peerRoom,
            deviceId: sanitizeLanDeviceId(msg.deviceId) || peerRoom,
            transportId: sanitizeLanDeviceId(msg.transportId) || peerRoom,
          });
        }
      };

      for (const topic of mqttTopicsRef.current) {
        const unsub = client.subscribe(topic, handleTopicMessage);
        mqttUnsubsRef.current.push(unsub);
      }

      if (client.isConnected()) {
        publishMqttAnnounce(true);
      } else {
        client.ensureConnected();
        if (p2pFallbackTimerRef.current) clearTimeout(p2pFallbackTimerRef.current);
        p2pFallbackTimerRef.current = setTimeout(() => {
          if (!unmountedRef.current && !mqttConnectedRef.current) {
            startP2pLobbyFallback(uniqueHashes);
          }
        }, P2P_FALLBACK_DELAY_MS);
      }
    },
    [buildMqttAnnouncePayload, emitMqttPeers, publishMqttAnnounce, startP2pLobbyFallback]
  );

  // Track shared MQTT connection status (lightweight single WS shared with paired-device rendezvous)
  useEffect(() => {
    const client = getSharedMqttSignal();
    if (!client) {
      setMqttStatus('unavailable');
      return;
    }

    const unsubStatus = client.onStatusChange((connected) => {
      if (unmountedRef.current) return;
      mqttConnectedRef.current = connected;
      if (connected) {
        setMqttStatus('ready');
        teardownP2pLobby();
        publishMqttAnnounce(true);
      } else {
        setMqttStatus('connecting');
      }
    });

    const announceTimer = setInterval(() => {
      if (unmountedRef.current || document.visibilityState === 'hidden') return;
      emitMqttPeers();
      if (mqttConnectedRef.current) {
        publishMqttAnnounce(mqttPeersRef.current.length === 0);
      }
    }, MQTT_ANNOUNCE_INTERVAL_MS);

    return () => {
      unsubStatus();
      clearInterval(announceTimer);
    };
  }, [emitMqttPeers, publishMqttAnnounce, teardownP2pLobby]);

  // Progressive dual-stack network hint discovery:
  // joins Wi-Fi topic the INSTANT the first IPv4/IPv6 hint arrives (~180ms)
  useEffect(() => {
    let active = true;

    const runDiscoveryProbe = () => {
      void gatherNetworkHintsProgressive((hints) => {
        if (!active || unmountedRef.current || hints.length === 0) return;
        stunHintsRef.current = hints;
        if (modeRef.current === 'ws') {
          sendWsAnnounce();
        } else if (modeRef.current === 'http') {
          void sendHttpAnnounce();
        }
        void Promise.all(hints.map((t) => hashNetworkToken(t))).then((hashes) => {
          if (!active || unmountedRef.current) return;
          applyMqttHashes(hashes);
        });
      }, 2800);
    };

    runDiscoveryProbe();

    // Light background retry only when no device has been discovered yet
    const autoScanTimer = setInterval(() => {
      if (!active || unmountedRef.current || document.visibilityState === 'hidden') return;
      const missingPeers =
        mqttPeersRef.current.length === 0 &&
        serverPeersRef.current.length === 0 &&
        p2pPeersRef.current.length === 0;
      if (hashesRef.current.length === 0) {
        runDiscoveryProbe();
      } else if (missingPeers) {
        if (mqttConnectedRef.current) {
          publishMqttAnnounce(true);
        } else {
          getSharedMqttSignal()?.ensureConnected();
          lobbyRef.current?.refresh();
        }
        if (modeRef.current === 'ws' && wsRef.current?.readyState === WebSocket.OPEN) {
          sendWsAnnounce();
          try {
            wsRef.current.send(JSON.stringify({ type: 'refresh' }));
          } catch {
            // Ignore
          }
        } else if (modeRef.current === 'http') {
          void sendHttpAnnounce();
        }
      }
    }, 6500);

    return () => {
      active = false;
      clearInterval(autoScanTimer);
    };
  }, [applyMqttHashes, publishMqttAnnounce, sendHttpAnnounce, sendWsAnnounce]);

  // Initial mount & clean exit lifecycle
  useEffect(() => {
    unmountedRef.current = false;
    connectWs();

    const handleLeave = () => {
      publishMqttBye();
      if (modeRef.current === 'http' && selfIdRef.current && navigator.sendBeacon) {
        const blob = new Blob([JSON.stringify({ peerId: selfIdRef.current })], {
          type: 'application/json',
        });
        navigator.sendBeacon('/api/discovery/leave', blob);
      }
      teardownP2pLobby();
    };

    const wakeDiscovery = () => {
      if (modeRef.current === 'ws' && wsRef.current?.readyState === WebSocket.OPEN) {
        sendWsAnnounce();
      } else if (modeRef.current === 'http') {
        void sendHttpAnnounce();
      } else {
        retryCountRef.current = 0;
        connectWs();
      }
      const client = getSharedMqttSignal();
      client?.ensureConnected();
      if (hashesRef.current.length > 0) {
        applyMqttHashes(hashesRef.current);
      } else {
        void gatherNetworkHintsProgressive((hints) => {
          if (unmountedRef.current || hints.length === 0) return;
          stunHintsRef.current = hints;
          void Promise.all(hints.map((t) => hashNetworkToken(t))).then((hashes) => {
            if (!unmountedRef.current) applyMqttHashes(hashes);
          });
        }, 2500);
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        wakeDiscovery();
      }
    };

    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        wakeDiscovery();
      }
    };

    const handleOnline = () => {
      retryCountRef.current = 0;
      lastHashKeyRef.current = '';
      mqttPeersMapRef.current.clear();
      setMqttPeers([]);
      connectWs();
      getSharedMqttSignal()?.ensureConnected();
      void gatherNetworkHintsProgressive((hints) => {
        if (unmountedRef.current || hints.length === 0) return;
        stunHintsRef.current = hints;
        void Promise.all(hints.map((t) => hashNetworkToken(t))).then((hashes) => {
          if (!unmountedRef.current) applyMqttHashes(hashes);
        });
      }, 2800);
    };

    window.addEventListener('pagehide', handleLeave);
    window.addEventListener('pageshow', handlePageShow);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleOnline);

    return () => {
      unmountedRef.current = true;
      handleLeave();
      mqttUnsubsRef.current.forEach((unsub) => unsub());
      mqttUnsubsRef.current = [];
      window.removeEventListener('pagehide', handleLeave);
      window.removeEventListener('pageshow', handlePageShow);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', handleOnline);
      stopPolling();
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (wsRef.current) {
        try {
          wsRef.current.close();
        } catch {
          // Ignore
        }
        wsRef.current = null;
      }
    };
  }, [applyMqttHashes, connectWs, publishMqttBye, sendHttpAnnounce, sendWsAnnounce, stopPolling, teardownP2pLobby]);

  // Re-announce whenever roomId, availability, or custom deviceName changes
  useEffect(() => {
    if (serverStatus === 'ready') {
      if (modeRef.current === 'ws') {
        sendWsAnnounce();
      } else if (modeRef.current === 'http') {
        void sendHttpAnnounce();
      }
    }
    if (mqttStatus === 'ready') {
      publishMqttAnnounce(false);
    }
    if (p2pStatus === 'ready') {
      lobbyRef.current?.notifyProfileChange();
    }
  }, [roomId, isConnected, deviceName, serverStatus, mqttStatus, p2pStatus, publishMqttAnnounce, sendWsAnnounce, sendHttpAnnounce]);

  const refresh = useCallback(() => {
    getSharedMqttSignal()?.ensureConnected();
    if (mqttConnectedRef.current && mqttTopicsRef.current.length > 0) {
      publishMqttAnnounce(true);
    }
    void gatherNetworkHintsProgressive((hints) => {
      if (unmountedRef.current || hints.length === 0) return;
      stunHintsRef.current = hints;
      if (modeRef.current === 'ws' && wsRef.current?.readyState === WebSocket.OPEN) {
        sendWsAnnounce();
        try {
          wsRef.current.send(JSON.stringify({ type: 'refresh' }));
        } catch {
          // Ignore
        }
      } else if (modeRef.current === 'http') {
        void sendHttpAnnounce();
      } else {
        retryCountRef.current = 0;
        connectWs();
      }
      void Promise.all(hints.map((t) => hashNetworkToken(t))).then((hashes) => {
        if (!unmountedRef.current) applyMqttHashes(hashes);
      });
    }, 2400);
  }, [applyMqttHashes, connectWs, publishMqttAnnounce, sendHttpAnnounce, sendWsAnnounce]);

  const sendPairRequest = useCallback((targetId: string) => {
    const inServer = serverPeersRef.current.some((p) => p.id === targetId);
    const inMqtt = mqttPeersRef.current.some((p) => p.id === targetId);
    const inP2p = p2pPeersRef.current.some((p) => p.id === targetId);

    if (inServer || (!inMqtt && !inP2p)) {
      if (modeRef.current === 'ws' && wsRef.current?.readyState === WebSocket.OPEN) {
        try {
          wsRef.current.send(JSON.stringify({ type: 'pair:request', targetId }));
          return true;
        } catch {
          // Fall through
        }
      }
      if (modeRef.current === 'http' && selfIdRef.current && inServer) {
        void fetch('/api/discovery/pair-request', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fromId: selfIdRef.current, targetId }),
        }).catch(() => {});
        return true;
      }
    }

    if (inMqtt && mqttConnectedRef.current) {
      const client = getSharedMqttSignal();
      if (client) {
        const payload = JSON.stringify({
          type: 'pair:request',
          targetId,
          fromId: lanSelfIdRef.current,
          fromName: deviceNameRef.current,
          fromType: deviceTypeRef.current,
          roomId: roomIdRef.current,
          deviceId: canonicalIdRef.current || roomIdRef.current,
          transportId: roomIdRef.current,
        });
        let sent = false;
        for (const topic of mqttTopicsRef.current) {
          if (client.publish(topic, payload, false)) sent = true;
        }
        if (sent) return true;
      }
    }

    if (lobbyRef.current) {
      return lobbyRef.current.sendPairRequest(targetId);
    }
    return false;
  }, []);

  // Merge peers from server, instant MQTT Wi-Fi bus, and P2P fallback, deduplicated by canonical deviceId
  const nearbyDevices: LanPeer[] = [];
  const seenKeys = new Set<string>();
  const normalizedSelfKey = (canonicalDeviceId || roomId).trim().toUpperCase();
  const normalizedSelfRoom = roomId.trim().toUpperCase();
  for (const peer of [...serverPeers, ...mqttPeers, ...p2pPeers]) {
    const peerKey = (peer.deviceId || peer.roomId).trim().toUpperCase();
    const peerRoom = peer.roomId.trim().toUpperCase();
    if (
      !peerKey ||
      peerKey === normalizedSelfKey ||
      peerRoom === normalizedSelfRoom ||
      seenKeys.has(peerKey)
    ) {
      continue;
    }
    seenKeys.add(peerKey);
    nearbyDevices.push({
      ...peer,
      deviceId: peer.deviceId || peer.roomId,
      transportId: peer.transportId || peer.roomId,
    });
  }

  const status: DiscoveryStatus =
    serverStatus === 'ready' || mqttStatus === 'ready' || p2pStatus === 'ready'
      ? 'ready'
      : serverStatus === 'connecting' || mqttStatus === 'connecting' || p2pStatus === 'connecting'
        ? 'connecting'
        : 'unavailable';

  const transport: DiscoveryTransport =
    serverTransport === 'ws' && mqttStatus === 'ready'
      ? 'ws+mqtt'
      : serverTransport === 'http' && mqttStatus === 'ready'
        ? 'http+mqtt'
        : mqttStatus === 'ready'
          ? 'mqtt'
          : serverTransport === 'ws' && p2pStatus === 'ready'
            ? 'ws+p2p'
            : serverTransport === 'http' && p2pStatus === 'ready'
              ? 'http+p2p'
              : serverTransport !== 'none'
                ? serverTransport
                : p2pStatus === 'ready'
                  ? 'p2p'
                  : 'none';

  return {
    status,
    transport,
    nearbyDevices,
    networkCodes,
    deviceName,
    setDeviceName,
    refresh,
    sendPairRequest,
  };
}
