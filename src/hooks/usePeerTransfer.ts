import { useCallback, useEffect, useRef, useState } from 'react';
import Peer, { type DataConnection } from 'peerjs';
import type {
  ActivityItem,
  CompletedTransferPayload,
  ConnectionState,
  ControlMessage,
  FileTransferItem,
  TextMessageItem,
} from '../types/transfer';
import {
  PEER_PREFIX,
  createTransferId,
  detectDeviceName,
  generateRoomId,
  normalizeRoomId,
  triggerFileDownload,
} from '../utils/format';

const CHUNK_SIZE = 128 * 1024; // 128 KB per WebRTC chunk
const HIGH_WATER_MARK = 1024 * 1024; // 1 MB buffer ceiling
const LOW_WATER_THRESHOLD = 256 * 1024; // 256 KB resume threshold
const HEADER_ID_BYTES = 36; // Fixed ASCII UUID length
const HEADER_TOTAL_BYTES = HEADER_ID_BYTES + 4; // + 4-byte uint32 chunkIndex
const UI_UPDATE_INTERVAL_MS = 100;

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

interface QueuedSend {
  id: string;
  file: File;
  isZip: boolean;
  fileCount: number;
}

interface IncomingBuffer {
  id: string;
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

export function usePeerTransfer({
  autoDownload,
  onNotify,
  onTransferCompleted,
}: UsePeerTransferOptions) {
  const [roomId, setRoomId] = useState<string>('');
  const [isHostMode, setIsHostMode] = useState<boolean>(true);
  const [connectionState, setConnectionState] = useState<ConnectionState>('initializing');
  const [remoteDeviceName, setRemoteDeviceName] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [activities, setActivities] = useState<ActivityItem[]>([]);
  const [isSending, setIsSending] = useState<boolean>(false);

  const peerRef = useRef<Peer | null>(null);
  const connRef = useRef<DataConnection | null>(null);
  const autoDownloadRef = useRef(autoDownload);
  const onNotifyRef = useRef(onNotify);
  const onTransferCompletedRef = useRef(onTransferCompleted);
  const roomIdRef = useRef<string>('');
  const remoteDeviceNameRef = useRef<string | null>(null);
  const sendQueueRef = useRef<QueuedSend[]>([]);
  const processingQueueRef = useRef(false);
  const cancelledIdsRef = useRef<Set<string>>(new Set());
  const incomingRef = useRef<Map<string, IncomingBuffer>>(new Map());
  const blobUrlsRef = useRef<string[]>([]);
  const heartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const mountedRef = useRef(true);
  const localDeviceNameRef = useRef(detectDeviceName());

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
    roomIdRef.current = roomId;
  }, [roomId]);

  useEffect(() => {
    remoteDeviceNameRef.current = remoteDeviceName;
  }, [remoteDeviceName]);

  const stopHeartbeat = useCallback(() => {
    if (heartbeatRef.current) {
      clearInterval(heartbeatRef.current);
      heartbeatRef.current = null;
    }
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

  const handleControlMessage = useCallback(
    (msg: ControlMessage, conn: DataConnection) => {
      switch (msg.type) {
        case 'hello': {
          setRemoteDeviceName(msg.deviceName || 'Thiết bị kết nối');
          break;
        }
        case 'ping': {
          sendControl(conn, { type: 'pong' });
          break;
        }
        case 'pong': {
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
          const buffer: IncomingBuffer = {
            id: msg.id,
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
            status: 'transferring',
            progress: msg.size === 0 ? 100 : 0,
            bytesTransferred: 0,
            speedBps: 0,
            etaSeconds: null,
            startedAt: now,
          };
          prependActivity(fileItem);
          break;
        }
        case 'file-end': {
          const buf = incomingRef.current.get(msg.id);
          if (!buf) return;
          incomingRef.current.delete(msg.id);

          if (cancelledIdsRef.current.has(msg.id)) {
            cancelledIdsRef.current.delete(msg.id);
            return;
          }

          const blobParts = buf.chunks.filter(Boolean);
          const blob = new Blob(blobParts, { type: buf.mimeType });
          const blobUrl = URL.createObjectURL(blob);
          blobUrlsRef.current.push(blobUrl);

          const elapsedSec = Math.max(0.1, (Date.now() - buf.startedAt) / 1000);
          const avgSpeed = buf.size / elapsedSec;

          updateFileActivity(buf.id, {
            status: 'completed',
            progress: 100,
            bytesTransferred: buf.size,
            speedBps: avgSpeed,
            etaSeconds: 0,
            completedAt: Date.now(),
            blobUrl,
          });

          onNotifyRef.current(`Đã nhận xong: ${buf.name}`, 'success');

          onTransferCompletedRef.current?.({
            fileName: buf.name,
            direction: 'receive',
            size: buf.size,
            mimeType: buf.mimeType,
            isZip: buf.isZip,
            fileCount: buf.fileCount,
            roomId: roomIdRef.current,
            peerDeviceName: remoteDeviceNameRef.current || 'Thiết bị đối tác',
          });

          if (autoDownloadRef.current) {
            triggerFileDownload(blobUrl, buf.name);
          }
          break;
        }
        case 'file-cancel': {
          cancelledIdsRef.current.add(msg.id);
          incomingRef.current.delete(msg.id);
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
    [prependActivity, sendControl, updateFileActivity]
  );

  const handleBinaryPacket = useCallback(
    (buffer: ArrayBuffer) => {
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
    async (data: unknown, conn: DataConnection) => {
      if (typeof data === 'string') {
        try {
          const parsed = JSON.parse(data) as ControlMessage;
          if (parsed && typeof parsed.type === 'string') {
            handleControlMessage(parsed, conn);
          }
        } catch {
          // Ignore malformed control payload
        }
        return;
      }

      if (data instanceof ArrayBuffer) {
        handleBinaryPacket(data);
        return;
      }

      if (ArrayBuffer.isView(data)) {
        const copy = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
        handleBinaryPacket(copy as ArrayBuffer);
        return;
      }

      if (typeof Blob !== 'undefined' && data instanceof Blob) {
        const arrBuf = await data.arrayBuffer();
        handleBinaryPacket(arrBuf);
      }
    },
    [handleBinaryPacket, handleControlMessage]
  );

  const setupConnection = useCallback(
    (conn: DataConnection) => {
      // Cleanly replace any existing connection
      if (connRef.current && connRef.current !== conn) {
        try {
          connRef.current.close();
        } catch {
          // Ignore
        }
      }

      connRef.current = conn;
      setErrorMessage(null);

      const onOpen = () => {
        if (!mountedRef.current || connRef.current !== conn) return;
        setConnectionState('connected');
        setErrorMessage(null);

        // Configure binaryType for fast raw ArrayBuffer delivery
        const dc = getUnderlyingDataChannel(conn);
        if (dc) {
          try {
            dc.binaryType = 'arraybuffer';
            dc.bufferedAmountLowThreshold = LOW_WATER_THRESHOLD;
          } catch {
            // Ignore
          }
        }

        // Send device greeting
        sendControl(conn, {
          type: 'hello',
          deviceName: localDeviceNameRef.current,
        });

        // Start lightweight heartbeat
        stopHeartbeat();
        heartbeatRef.current = setInterval(() => {
          if (conn.open) {
            sendControl(conn, { type: 'ping' });
          }
        }, 15000);

        onNotifyRef.current('Hai thiết bị đã kết nối thành công', 'success');
      };

      const onClose = () => {
        if (!mountedRef.current || connRef.current !== conn) return;
        stopHeartbeat();
        connRef.current = null;
        setRemoteDeviceName(null);
        setConnectionState('disconnected');

        // Mark any in-flight incoming buffers as error
        incomingRef.current.forEach((buf) => {
          updateFileActivity(buf.id, {
            status: 'error',
            speedBps: 0,
            etaSeconds: null,
            errorMessage: 'Kết nối bị ngắt giữa chừng',
          });
        });
        incomingRef.current.clear();

        onNotifyRef.current('Kết nối giữa hai thiết bị đã đóng', 'info');
      };

      const onError = (err: unknown) => {
        if (!mountedRef.current || connRef.current !== conn) return;
        const msg = err instanceof Error ? err.message : 'Lỗi truyền dữ liệu P2P';
        setErrorMessage(msg);
        setConnectionState('error');
        onNotifyRef.current(msg, 'error');
      };

      conn.on('open', onOpen);
      conn.on('data', (data) => {
        void handleIncomingData(data, conn);
      });
      conn.on('close', onClose);
      conn.on('error', onError);

      if (conn.open) {
        onOpen();
      }
    },
    [handleIncomingData, sendControl, stopHeartbeat, updateFileActivity]
  );

  const destroyPeer = useCallback(() => {
    stopHeartbeat();
    if (connRef.current) {
      try {
        connRef.current.close();
      } catch {
        // Ignore
      }
      connRef.current = null;
    }
    if (peerRef.current) {
      try {
        peerRef.current.destroy();
      } catch {
        // Ignore
      }
      peerRef.current = null;
    }
  }, [stopHeartbeat]);

  const startHostRoom = useCallback(
    (forcedId?: string) => {
      destroyPeer();
      const targetId = forcedId ? normalizeRoomId(forcedId) : generateRoomId(6);
      setRoomId(targetId);
      setIsHostMode(true);
      setRemoteDeviceName(null);
      setErrorMessage(null);
      setConnectionState('initializing');

      const peer = new Peer(`${PEER_PREFIX}${targetId}`, {
        config: { iceServers: ICE_SERVERS },
        debug: 0,
      });

      peerRef.current = peer;

      peer.on('open', () => {
        if (!mountedRef.current || peerRef.current !== peer) return;
        setConnectionState('waiting');
      });

      peer.on('connection', (incomingConn) => {
        if (!mountedRef.current || peerRef.current !== peer) return;
        setConnectionState('connecting');
        setupConnection(incomingConn);
      });

      peer.on('disconnected', () => {
        if (!mountedRef.current || peerRef.current !== peer) return;
        // Attempt silent signaling reconnect if peer is not destroyed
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
        if (errType === 'unavailable-id') {
          // Collision on signaling broker — silently retry with a fresh short ID
          startHostRoom();
          return;
        }
        const message =
          errType === 'network' || errType === 'server-error' || errType === 'socket-error'
            ? 'Không thể kết nối máy chủ tín hiệu WebRTC. Hãy kiểm tra mạng và thử lại.'
            : err.message || 'Đã xảy ra lỗi kết nối.';
        setErrorMessage(message);
        setConnectionState('error');
      });
    },
    [destroyPeer, setupConnection]
  );

  const connectToRoom = useCallback(
    (rawTargetId: string) => {
      const normalized = normalizeRoomId(rawTargetId);
      if (normalized.length < 4) {
        onNotifyRef.current('Mã phòng không hợp lệ (tối thiểu 4 ký tự).', 'error');
        return;
      }

      setErrorMessage(null);
      setConnectionState('connecting');
      setRoomId(normalized);
      setIsHostMode(false);

      const initiateDial = (peer: Peer) => {
        const conn = peer.connect(`${PEER_PREFIX}${normalized}`, {
          reliable: true,
          serialization: 'raw',
        });
        setupConnection(conn);
      };

      const existingPeer = peerRef.current;
      if (existingPeer && !existingPeer.destroyed && existingPeer.open) {
        initiateDial(existingPeer);
        return;
      }

      destroyPeer();
      const guestPeer = new Peer({
        config: { iceServers: ICE_SERVERS },
        debug: 0,
      });
      peerRef.current = guestPeer;

      guestPeer.on('open', () => {
        if (!mountedRef.current || peerRef.current !== guestPeer) return;
        initiateDial(guestPeer);
      });

      guestPeer.on('error', (err) => {
        if (!mountedRef.current || peerRef.current !== guestPeer) return;
        const errType = (err as { type?: string }).type;
        const message =
          errType === 'peer-unavailable'
            ? `Không tìm thấy phòng ${normalized}. Hãy kiểm tra mã phòng hoặc mở lại trang trên thiết bị gửi.`
            : errType === 'network' || errType === 'server-error'
              ? 'Không thể kết nối máy chủ tín hiệu WebRTC. Vui lòng thử lại.'
              : err.message || 'Không thể kết nối đến thiết bị kia.';
        setErrorMessage(message);
        setConnectionState('error');
        onNotifyRef.current(message, 'error');
      });
    },
    [destroyPeer, setupConnection]
  );

  const disconnectCurrent = useCallback(() => {
    stopHeartbeat();
    if (connRef.current) {
      try {
        connRef.current.close();
      } catch {
        // Ignore
      }
      connRef.current = null;
    }
    setRemoteDeviceName(null);
    setErrorMessage(null);

    if (isHostMode && peerRef.current && !peerRef.current.destroyed && peerRef.current.open) {
      setConnectionState('waiting');
    } else {
      startHostRoom();
    }
  }, [isHostMode, startHostRoom, stopHeartbeat]);

  const regenerateRoom = useCallback(() => {
    // Strip ?room= from URL cleanly if present
    if (typeof window !== 'undefined' && window.location.search.includes('room=')) {
      const cleanUrl = `${window.location.origin}${window.location.pathname}${window.location.hash}`;
      window.history.replaceState({}, '', cleanUrl);
    }
    startHostRoom();
    onNotifyRef.current('Đã tạo mã phòng mới', 'info');
  }, [startHostRoom]);

  // Initial mount: auto-join if ?room=<ID> is in URL, else host a new room
  useEffect(() => {
    mountedRef.current = true;
    const params = new URLSearchParams(window.location.search);
    const urlRoom = params.get('room');
    if (urlRoom && normalizeRoomId(urlRoom).length >= 4) {
      connectToRoom(urlRoom);
    } else {
      startHostRoom();
    }

    return () => {
      mountedRef.current = false;
      destroyPeer();
      blobUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
      blobUrlsRef.current = [];
    };
    // Run once on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const processSendQueue = useCallback(async () => {
    if (processingQueueRef.current) return;
    processingQueueRef.current = true;
    setIsSending(true);

    try {
      while (sendQueueRef.current.length > 0) {
        const job = sendQueueRef.current.shift()!;
        const conn = connRef.current;

        if (!conn || !conn.open) {
          updateFileActivity(job.id, {
            status: 'error',
            speedBps: 0,
            etaSeconds: null,
            errorMessage: 'Chưa kết nối tới thiết bị nhận',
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
          for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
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

        // Wait briefly for trailing buffer to flush so progress aligns cleanly with completion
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

        onNotifyRef.current(`Đã gửi xong: ${job.file.name}`, 'success');

        onTransferCompletedRef.current?.({
          fileName: job.file.name,
          direction: 'send',
          size: totalSize,
          mimeType: job.file.type || 'application/octet-stream',
          isZip: job.isZip,
          fileCount: job.fileCount,
          roomId: roomIdRef.current,
          peerDeviceName: remoteDeviceNameRef.current || 'Thiết bị đối tác',
        });
      }
    } finally {
      processingQueueRef.current = false;
      setIsSending(false);
    }
  }, [sendControl, updateFileActivity]);

  const sendFiles = useCallback(
    (files: Array<{ file: File; isZip?: boolean; fileCount?: number }>) => {
      const conn = connRef.current;
      if (!conn || !conn.open) {
        onNotifyRef.current('Hãy kết nối hai thiết bị trước khi gửi tệp.', 'error');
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
          file: entry.file,
          isZip,
          fileCount,
        });
      }

      void processSendQueue();
      return true;
    },
    [prependActivity, processSendQueue]
  );

  const sendTextMessage = useCallback(
    (rawContent: string) => {
      const content = rawContent.trim();
      if (!content) return false;

      const conn = connRef.current;
      if (!conn || !conn.open) {
        onNotifyRef.current('Hãy kết nối hai thiết bị trước khi gửi tin nhắn.', 'error');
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
    [prependActivity, sendControl]
  );

  const cancelTransfer = useCallback(
    (id: string) => {
      cancelledIdsRef.current.add(id);
      sendQueueRef.current = sendQueueRef.current.filter((job) => job.id !== id);
      incomingRef.current.delete(id);
      sendControl(connRef.current, { type: 'file-cancel', id });
      updateFileActivity(id, {
        status: 'cancelled',
        speedBps: 0,
        etaSeconds: null,
        errorMessage: 'Đã hủy',
      });
    },
    [sendControl, updateFileActivity]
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

  const shareUrl =
    typeof window !== 'undefined' && roomId
      ? `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(roomId)}`
      : '';

  return {
    roomId,
    shareUrl,
    isHostMode,
    connectionState,
    remoteDeviceName,
    errorMessage,
    activities,
    isSending,
    connectToRoom,
    disconnectCurrent,
    regenerateRoom,
    sendFiles,
    sendTextMessage,
    cancelTransfer,
    clearHistory,
    wipeAllSession,
  };
}
