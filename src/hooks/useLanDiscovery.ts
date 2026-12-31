import { useCallback, useEffect, useRef, useState } from 'react';
import type { IncomingPairRequest, LanPeer } from '../types/transfer';
import { detectDeviceName, detectDeviceType } from '../utils/format';
import {
  gatherNetworkHintsWithFallback,
  hashNetworkToken,
} from '../utils/networkHints';
import { P2pLanLobby } from '../utils/p2pLanLobby';

export type DiscoveryStatus = 'connecting' | 'ready' | 'unavailable';
export type DiscoveryTransport = 'ws+p2p' | 'http+p2p' | 'ws' | 'http' | 'p2p' | 'none';

interface UseLanDiscoveryOptions {
  roomId: string;
  canonicalDeviceId?: string;
  isConnected: boolean;
  onIncomingPairRequest?: (req: IncomingPairRequest) => void;
}

const HTTP_POLL_INTERVAL_MS = 3500;
const DEVICE_NAME_STORAGE_KEY = 'tfnb-device-name';

export function useLanDiscovery({
  roomId,
  canonicalDeviceId,
  isConnected,
  onIncomingPairRequest,
}: UseLanDiscoveryOptions) {
  const [serverStatus, setServerStatus] = useState<DiscoveryStatus>('connecting');
  const [serverTransport, setServerTransport] = useState<'ws' | 'http' | 'none'>('none');
  const [p2pStatus, setP2pStatus] = useState<DiscoveryStatus>('connecting');
  const [serverPeers, setServerPeers] = useState<LanPeer[]>([]);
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
  const p2pSelfIdRef = useRef<string>(
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `p2p-${Math.random().toString(36).slice(2, 12)}`
  );
  const lobbyRef = useRef<P2pLanLobby | null>(null);
  const serverPeersRef = useRef<LanPeer[]>([]);
  const p2pPeersRef = useRef<LanPeer[]>([]);
  const stunHintsRef = useRef<string[]>([]);
  const lastHintKeyRef = useRef<string>('');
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
    p2pPeersRef.current = p2pPeers;
  }, [p2pPeers]);

  const getLobbyProfile = useCallback(
    () => ({
      selfId: p2pSelfIdRef.current,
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

    // If WS handshake takes too long (blocked by proxy or static host), fall back quickly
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
            fromType:
              data.fromType === 'mobile' || data.fromType === 'tablet' || data.fromType === 'desktop'
                ? data.fromType
                : 'desktop',
            roomId: String(data.roomId),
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

  const initOrUpdateP2pLobby = useCallback(
    async (tokens: string[]) => {
      if (unmountedRef.current) return;
      if (tokens.length === 0) {
        setP2pStatus('unavailable');
        return;
      }
      const key = tokens.join('|');
      if (key === lastHintKeyRef.current && lobbyRef.current) {
        lobbyRef.current.refresh();
        return;
      }

      const myGen = (lobbyGenRef.current += 1);
      lastHintKeyRef.current = key;

      const hashes = await Promise.all(tokens.map((t) => hashNetworkToken(t)));
      if (unmountedRef.current || lobbyGenRef.current !== myGen) return;
      setNetworkCodes(hashes.slice(0, 2).map((h) => h.slice(0, 4).toUpperCase()));

      lobbyRef.current?.destroy();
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

  // Gather public IPv4/IPv6 tokens (STUN + ipify fallback) to power both dual-stack server matching
  // and the serverless PeerJS Wi-Fi lobby (works on ais-pre, GitHub Pages, Firebase Hosting, PWAs).
  // Automatically retries if initial discovery returned empty/partial tokens or lobby was torn down.
  useEffect(() => {
    let active = true;

    let dualStackRetries = 0;

    const runDiscoveryProbe = (isBackground = false) => {
      void gatherNetworkHintsWithFallback(3200).then((hints) => {
        if (!active || unmountedRef.current) return;
        if (hints.length > 0) {
          if (isBackground && hints.length < stunHintsRef.current.length && lobbyRef.current) {
            lobbyRef.current.refresh();
            return;
          }
          stunHintsRef.current = hints;
          if (modeRef.current === 'ws') {
            sendWsAnnounce();
          } else if (modeRef.current === 'http') {
            void sendHttpAnnounce();
          }
          void initOrUpdateP2pLobby(hints);
        } else if (!lobbyRef.current) {
          setP2pStatus('unavailable');
        }
      });
    };

    runDiscoveryProbe(false);

    // Auto-scan background loop so devices opening at different times or recovering from
    // slow mobile DNS/Wi-Fi always find each other without manual refresh clicks.
    const autoScanTimer = setInterval(() => {
      if (!active || unmountedRef.current || document.visibilityState === 'hidden') return;
      const missingPeers = p2pPeersRef.current.length === 0 && serverPeersRef.current.length === 0;
      const needsEmptyHints = !lobbyRef.current || stunHintsRef.current.length === 0;
      const needsDualStack = missingPeers && stunHintsRef.current.length < 2 && dualStackRetries < 3;
      if (needsEmptyHints || needsDualStack) {
        if (needsDualStack && !needsEmptyHints) dualStackRetries += 1;
        runDiscoveryProbe(true);
      } else if (missingPeers) {
        lobbyRef.current?.refresh();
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
  }, [initOrUpdateP2pLobby, sendHttpAnnounce, sendWsAnnounce]);

  // Initial mount & clean exit lifecycle
  useEffect(() => {
    unmountedRef.current = false;
    connectWs();

    const handleLeave = () => {
      if (modeRef.current === 'http' && selfIdRef.current && navigator.sendBeacon) {
        const blob = new Blob([JSON.stringify({ peerId: selfIdRef.current })], {
          type: 'application/json',
        });
        navigator.sendBeacon('/api/discovery/leave', blob);
      }
      lobbyGenRef.current += 1;
      lobbyRef.current?.destroy();
      lobbyRef.current = null;
      lastHintKeyRef.current = '';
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
      if (lobbyRef.current) {
        lobbyRef.current.refresh();
      } else {
        // Recreate lobby immediately if it was destroyed by iOS pagehide/bfcache
        void gatherNetworkHintsWithFallback(3000).then((hints) => {
          if (unmountedRef.current) return;
          if (hints.length > 0) stunHintsRef.current = hints;
          void initOrUpdateP2pLobby(hints);
        });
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
      connectWs();
      void gatherNetworkHintsWithFallback(3000).then((hints) => {
        if (unmountedRef.current) return;
        stunHintsRef.current = hints;
        void initOrUpdateP2pLobby(hints);
      });
    };

    window.addEventListener('pagehide', handleLeave);
    window.addEventListener('pageshow', handlePageShow);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleOnline);

    return () => {
      unmountedRef.current = true;
      handleLeave();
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
  }, [connectWs, initOrUpdateP2pLobby, sendHttpAnnounce, sendWsAnnounce, stopPolling]);

  // Re-announce whenever roomId, availability, or custom deviceName changes
  useEffect(() => {
    if (serverStatus === 'ready') {
      if (modeRef.current === 'ws') {
        sendWsAnnounce();
      } else if (modeRef.current === 'http') {
        void sendHttpAnnounce();
      }
    }
    if (p2pStatus === 'ready') {
      lobbyRef.current?.notifyProfileChange();
    }
  }, [roomId, isConnected, deviceName, serverStatus, p2pStatus, sendWsAnnounce, sendHttpAnnounce]);

  const refresh = useCallback(() => {
    void gatherNetworkHintsWithFallback(2000).then((hints) => {
      if (unmountedRef.current) return;
      if (hints.length > 0) stunHintsRef.current = hints;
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
      void initOrUpdateP2pLobby(hints);
    });
  }, [connectWs, initOrUpdateP2pLobby, sendHttpAnnounce, sendWsAnnounce]);

  const sendPairRequest = useCallback((targetId: string) => {
    // Route request through whichever discovery plane holds this peer
    const inServer = serverPeersRef.current.some((p) => p.id === targetId);
    const inP2p = p2pPeersRef.current.some((p) => p.id === targetId);

    if (inServer || !inP2p) {
      if (modeRef.current === 'ws' && wsRef.current?.readyState === WebSocket.OPEN) {
        try {
          wsRef.current.send(JSON.stringify({ type: 'pair:request', targetId }));
          return true;
        } catch {
          // Fall through to P2P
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

    if (lobbyRef.current) {
      return lobbyRef.current.sendPairRequest(targetId);
    }
    return false;
  }, []);

  // Merge peers from server discovery and serverless P2P Wi-Fi lobby, deduplicated by canonical deviceId
  const nearbyDevices: LanPeer[] = [];
  const seenKeys = new Set<string>();
  const normalizedSelfKey = (canonicalDeviceId || roomId).trim().toUpperCase();
  const normalizedSelfRoom = roomId.trim().toUpperCase();
  for (const peer of [...serverPeers, ...p2pPeers]) {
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
    serverStatus === 'ready' || p2pStatus === 'ready'
      ? 'ready'
      : serverStatus === 'connecting' || p2pStatus === 'connecting'
        ? 'connecting'
        : 'unavailable';

  const transport: DiscoveryTransport =
    serverTransport === 'ws' && p2pStatus === 'ready'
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
