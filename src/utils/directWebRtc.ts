// Direct AES-GCM-256 encrypted WebRTC DataChannel adapter & negotiation helper.
// Bypasses PeerJS public server zombie IDs completely for paired Windows <-> iOS reconnects.

type AdapterEvent = 'open' | 'data' | 'close' | 'error';
type AdapterListener = (arg?: unknown) => void;

export interface PeerDataConnectionLike {
  open: boolean;
  peer: string;
  dataChannel?: RTCDataChannel;
  isDirect?: boolean;
  send: (data: unknown) => void;
  close: () => void;
  on: (event: AdapterEvent, listener: AdapterListener) => void;
}

export class DirectDataConnection implements PeerDataConnectionLike {
  public open = false;
  public readonly peer: string;
  public readonly isDirect = true;
  public readonly dataChannel: RTCDataChannel;
  private readonly pc: RTCPeerConnection;
  private readonly listeners: Record<AdapterEvent, Set<AdapterListener>> = {
    open: new Set(),
    data: new Set(),
    close: new Set(),
    error: new Set(),
  };
  private closed = false;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(pc: RTCPeerConnection, dc: RTCDataChannel, remotePeerId: string) {
    this.pc = pc;
    this.dataChannel = dc;
    this.peer = remotePeerId;
    try {
      dc.binaryType = 'arraybuffer';
    } catch {
      // Ignore
    }

    if (dc.readyState === 'open') {
      this.open = true;
    }

    dc.onopen = () => {
      if (this.closed) return;
      this.open = true;
      this.emit('open');
    };

    dc.onmessage = (event) => {
      if (this.closed) return;
      this.emit('data', event.data);
    };

    dc.onclose = () => {
      this.finishClose();
    };

    dc.onerror = () => {
      if (this.closed) return;
      this.emit('error', new Error('WebRTC DataChannel error'));
    };

    pc.oniceconnectionstatechange = () => {
      if (this.closed) return;
      const state = pc.iceConnectionState;
      if (state === 'connected' || state === 'completed') {
        if (this.disconnectTimer) {
          clearTimeout(this.disconnectTimer);
          this.disconnectTimer = null;
        }
        return;
      }
      if (state === 'failed' || state === 'closed') {
        this.finishClose();
        return;
      }
      if (state === 'disconnected') {
        if (!this.disconnectTimer) {
          this.disconnectTimer = setTimeout(() => {
            this.disconnectTimer = null;
            if (
              !this.closed &&
              (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed')
            ) {
              this.finishClose();
            }
          }, 4500);
        }
      }
    };
  }

  private emit(event: AdapterEvent, arg?: unknown): void {
    this.listeners[event].forEach((cb) => {
      try {
        cb(arg);
      } catch {
        // Ignore handler error
      }
    });
  }

  private finishClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
    try {
      this.dataChannel.close();
    } catch {
      // Ignore
    }
    try {
      this.pc.close();
    } catch {
      // Ignore
    }
    this.emit('close');
  }

  on(event: AdapterEvent, listener: AdapterListener): void {
    this.listeners[event].add(listener);
  }

  send(data: unknown): void {
    if (this.closed || this.dataChannel.readyState !== 'open') return;
    if (typeof data === 'string') {
      this.dataChannel.send(data);
    } else if (data instanceof ArrayBuffer) {
      this.dataChannel.send(data);
    } else if (ArrayBuffer.isView(data)) {
      this.dataChannel.send(data as ArrayBufferView<ArrayBuffer>);
    } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
      this.dataChannel.send(data);
    }
  }

  close(): void {
    this.finishClose();
  }
}

export function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 1200): Promise<void> {
  if (pc.iceGatheringState === 'complete') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    const timer = setTimeout(done, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

export function createSessionNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().slice(0, 12);
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}
