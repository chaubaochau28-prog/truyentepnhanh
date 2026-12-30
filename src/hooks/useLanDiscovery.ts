import { useCallback, useEffect, useRef, useState } from 'react';
import type { IncomingPairRequest, LanPeer } from '../types/transfer';
import { detectDeviceName, detectDeviceType } from '../utils/format';

export type DiscoveryStatus = 'connecting' | 'ready' | 'unavailable';

interface UseLanDiscoveryOptions {
  roomId: string;
  isConnected: boolean;
  onIncomingPairRequest?: (req: IncomingPairRequest) => void;
}

export function useLanDiscovery({
  roomId,
  isConnected,
  onIncomingPairRequest,
}: UseLanDiscoveryOptions) {
  const [status, setStatus] = useState<DiscoveryStatus>('connecting');
  const [nearbyDevices, setNearbyDevices] = useState<LanPeer[]>([]);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryCountRef = useRef(0);
  const unmountedRef = useRef(false);
  const roomIdRef = useRef(roomId);
  const isAvailableRef = useRef(!isConnected);
  const deviceNameRef = useRef(detectDeviceName());
  const deviceTypeRef = useRef(detectDeviceType());
  const onRequestRef = useRef(onIncomingPairRequest);

  useEffect(() => {
    roomIdRef.current = roomId;
  }, [roomId]);

  useEffect(() => {
    isAvailableRef.current = !isConnected;
  }, [isConnected]);

  useEffect(() => {
    onRequestRef.current = onIncomingPairRequest;
  }, [onIncomingPairRequest]);

  const sendAnnounce = useCallback(() => {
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
        })
      );
    } catch {
      // Ignore
    }
  }, []);

  const connect = useCallback(() => {
    if (unmountedRef.current || typeof window === 'undefined') return;
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }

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
      setStatus('unavailable');
      return;
    }
    wsRef.current = ws;

    ws.onopen = () => {
      if (unmountedRef.current || wsRef.current !== ws) return;
      opened = true;
      retryCountRef.current = 0;
      setStatus('ready');
      sendAnnounce();
    };

    ws.onmessage = (event) => {
      if (unmountedRef.current || wsRef.current !== ws) return;
      try {
        const data = JSON.parse(String(event.data)) as Record<string, unknown>;
        if (data.type === 'presence:list' && Array.isArray(data.peers)) {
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
      if (unmountedRef.current || wsRef.current !== ws) return;
      wsRef.current = null;

      if (!opened && retryCountRef.current >= 2) {
        // Static hosting or proxy without WS support — degrade gracefully without spamming retries
        setStatus('unavailable');
        setNearbyDevices([]);
        return;
      }

      retryCountRef.current += 1;
      const delay = Math.min(8000, 1500 * retryCountRef.current);
      reconnectTimerRef.current = setTimeout(() => {
        connect();
      }, delay);
    };

    ws.onerror = () => {
      // Handled cleanly in onclose
    };
  }, [sendAnnounce]);

  useEffect(() => {
    unmountedRef.current = false;
    connect();
    return () => {
      unmountedRef.current = true;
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
  }, [connect]);

  // Re-announce whenever roomId or availability changes
  useEffect(() => {
    if (status === 'ready') {
      sendAnnounce();
    }
  }, [roomId, isConnected, status, sendAnnounce]);

  const refresh = useCallback(() => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      sendAnnounce();
      try {
        ws.send(JSON.stringify({ type: 'refresh' }));
      } catch {
        // Ignore
      }
      return;
    }
    retryCountRef.current = 0;
    connect();
  }, [connect, sendAnnounce]);

  const sendPairRequest = useCallback((targetId: string) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(
        JSON.stringify({
          type: 'pair:request',
          targetId,
        })
      );
      return true;
    } catch {
      return false;
    }
  }, []);

  return {
    status,
    nearbyDevices,
    refresh,
    sendPairRequest,
  };
}
