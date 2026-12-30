import { useCallback, useEffect, useRef, useState } from 'react';
import type { IncomingPairRequest, LanPeer } from '../types/transfer';
import { detectDeviceName, detectDeviceType } from '../utils/format';
import { gatherNetworkHints } from '../utils/networkHints';

export type DiscoveryStatus = 'connecting' | 'ready' | 'unavailable';
export type DiscoveryTransport = 'ws' | 'http' | 'none';

interface UseLanDiscoveryOptions {
  roomId: string;
  isConnected: boolean;
  onIncomingPairRequest?: (req: IncomingPairRequest) => void;
}

const HTTP_POLL_INTERVAL_MS = 3500;
const DEVICE_NAME_STORAGE_KEY = 'tfnb-device-name';

export function useLanDiscovery({
  roomId,
  isConnected,
  onIncomingPairRequest,
}: UseLanDiscoveryOptions) {
  const [status, setStatus] = useState<DiscoveryStatus>('connecting');
  const [transport, setTransport] = useState<DiscoveryTransport>('none');
  const [nearbyDevices, setNearbyDevices] = useState<LanPeer[]>([]);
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
  const stunHintsRef = useRef<string[]>([]);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const modeRef = useRef<DiscoveryTransport>('none');
  const retryCountRef = useRef(0);
  const unmountedRef = useRef(false);
  const roomIdRef = useRef(roomId);
  const isAvailableRef = useRef(!isConnected);
  const deviceNameRef = useRef(deviceName);
  const deviceTypeRef = useRef(detectDeviceType());
  const onRequestRef = useRef(onIncomingPairRequest);

  useEffect(() => {
    roomIdRef.current = roomId;
  }, [roomId]);

  useEffect(() => {
    isAvailableRef.current = !isConnected;
  }, [isConnected]);

  useEffect(() => {
    deviceNameRef.current = deviceName;
  }, [deviceName]);

  useEffect(() => {
    onRequestRef.current = onIncomingPairRequest;
  }, [onIncomingPairRequest]);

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
          deviceName: deviceNameRef.current,
          deviceType: deviceTypeRef.current,
          isAvailable: isAvailableRef.current,
          stunHints: stunHintsRef.current,
        }),
      });
      if (!res.ok) return false;
      const data = (await res.json()) as {
        selfId?: string;
        peers?: LanPeer[];
        requests?: IncomingPairRequest[];
      };
      if (unmountedRef.current) return false;
      if (data.selfId) selfIdRef.current = data.selfId;
      if (Array.isArray(data.peers)) setNearbyDevices(data.peers);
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
      setTransport('none');
      setStatus('unavailable');
      setNearbyDevices([]);
      return;
    }

    modeRef.current = 'http';
    setTransport('http');
    setStatus('ready');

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

    setStatus('connecting');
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

    // If WS handshake takes too long (blocked by proxy), switch quickly to HTTP polling
    const handshakeTimeout = setTimeout(() => {
      if (!opened && wsRef.current === ws) {
        try {
          ws.close();
        } catch {
          // Ignore
        }
      }
    }, 3500);

    ws.onopen = () => {
      clearTimeout(handshakeTimeout);
      if (unmountedRef.current || wsRef.current !== ws) return;
      opened = true;
      retryCountRef.current = 0;
      modeRef.current = 'ws';
      setTransport('ws');
      setStatus('ready');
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
          setNearbyDevices(data.peers as LanPeer[]);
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
        // WS handshake blocked or failed -> immediately fall back to HTTP REST discovery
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

  // Gather STUN IPv4/IPv6 network hints in background so dual-stack devices on same Wi-Fi always match
  useEffect(() => {
    let active = true;
    void gatherNetworkHints(1500).then((hints) => {
      if (!active || hints.length === 0) return;
      stunHintsRef.current = hints;
      if (modeRef.current === 'ws') {
        sendWsAnnounce();
      } else if (modeRef.current === 'http') {
        void sendHttpAnnounce();
      }
    });
    return () => {
      active = false;
    };
  }, [sendHttpAnnounce, sendWsAnnounce]);

  // Initial mount & clean exit beacon for HTTP fallback peers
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
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        if (modeRef.current === 'ws' && wsRef.current?.readyState === WebSocket.OPEN) {
          sendWsAnnounce();
        } else if (modeRef.current === 'http') {
          void sendHttpAnnounce();
        } else {
          retryCountRef.current = 0;
          connectWs();
        }
      }
    };

    const handleOnline = () => {
      retryCountRef.current = 0;
      connectWs();
    };

    window.addEventListener('pagehide', handleLeave);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleOnline);

    return () => {
      unmountedRef.current = true;
      handleLeave();
      window.removeEventListener('pagehide', handleLeave);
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
  }, [connectWs, sendHttpAnnounce, sendWsAnnounce, stopPolling]);

  // Re-announce whenever roomId, availability, or custom deviceName changes
  useEffect(() => {
    if (status !== 'ready') return;
    if (modeRef.current === 'ws') {
      sendWsAnnounce();
    } else if (modeRef.current === 'http') {
      void sendHttpAnnounce();
    }
  }, [roomId, isConnected, deviceName, status, sendWsAnnounce, sendHttpAnnounce]);

  const refresh = useCallback(() => {
    void gatherNetworkHints(1200).then((hints) => {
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
    });
  }, [connectWs, sendHttpAnnounce, sendWsAnnounce]);

  const sendPairRequest = useCallback((targetId: string) => {
    if (modeRef.current === 'ws' && wsRef.current?.readyState === WebSocket.OPEN) {
      try {
        wsRef.current.send(JSON.stringify({ type: 'pair:request', targetId }));
        return true;
      } catch {
        return false;
      }
    }
    if (modeRef.current === 'http' && selfIdRef.current) {
      void fetch('/api/discovery/pair-request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromId: selfIdRef.current, targetId }),
      }).catch(() => {});
      return true;
    }
    return false;
  }, []);

  return {
    status,
    transport,
    nearbyDevices,
    deviceName,
    setDeviceName,
    refresh,
    sendPairRequest,
  };
}
