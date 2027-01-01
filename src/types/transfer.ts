export type ConnectionState =
  | 'initializing'
  | 'waiting'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'error';

export type TransferDirection = 'send' | 'receive';

export type TransferStatus =
  | 'queued'
  | 'transferring'
  | 'completed'
  | 'cancelled'
  | 'error';

export interface FileTransferItem {
  kind: 'file';
  id: string;
  direction: TransferDirection;
  name: string;
  size: number;
  mimeType: string;
  isZip?: boolean;
  fileCount?: number;
  status: TransferStatus;
  progress: number; // 0 to 100
  bytesTransferred: number;
  speedBps: number; // bytes per second
  etaSeconds: number | null;
  startedAt: number;
  completedAt?: number;
  blobUrl?: string;
  errorMessage?: string;
}

export interface TextMessageItem {
  kind: 'text';
  id: string;
  direction: TransferDirection;
  content: string;
  timestamp: number;
}

export type ActivityItem = FileTransferItem | TextMessageItem;

export interface ScannedFile {
  file: File;
  relativePath: string;
}

export interface ZipProgressState {
  active: boolean;
  label: string;
  fileCount: number;
  percent: number;
  currentFile: string;
}

export interface StagedBatch {
  files: ScannedFile[];
  hasFolder: boolean;
  rootFolderName?: string;
  totalSize: number;
}

export type FilterTab = 'all' | 'files' | 'text';

export interface DeviceIdentity {
  deviceId: string;
  deviceName: string;
  deviceType: 'desktop' | 'mobile';
  isIos?: boolean;
}

export interface PairedDevice {
  peerId: string;
  name: string;
  deviceType: 'desktop' | 'mobile';
  trustToken: string;
  autoAccept: boolean;
  lastConnected: number;
  source?: 'qr' | 'lan';
  lastTransportId?: string;
  isIos?: boolean;
}

export interface PairingPinSession {
  pin: string;
  expiresAt: number;
  qrUrl: string;
}

export interface PendingAuthPrompt {
  deviceId: string;
  deviceName: string;
  deviceType: 'desktop' | 'mobile';
  reason: 'unknown' | 'token_mismatch';
}

export interface IncomingFilePrompt {
  id: string;
  peerId: string;
  senderName: string;
  fileName: string;
  size: number;
  isZip: boolean;
  fileCount: number;
}

// Wire protocol control messages (sent as UTF-8 JSON strings in raw DataChannel mode)
export type ControlMessage =
  | {
      type: 'PAIR_REQ';
      pin: string;
      deviceId: string;
      deviceName: string;
      deviceType: 'desktop' | 'mobile';
      isIos?: boolean;
    }
  | {
      type: 'PAIR_OK';
      trustToken: string;
      deviceId: string;
      deviceName: string;
      deviceType: 'desktop' | 'mobile';
      isIos?: boolean;
    }
  | {
      type: 'PAIR_REJECT';
      reason: string;
    }
  | {
      type: 'AUTH_HELLO';
      deviceId: string;
      trustToken: string;
      deviceName: string;
      deviceType?: 'desktop' | 'mobile';
      isIos?: boolean;
    }
  | {
      type: 'AUTH_OK';
      deviceId: string;
      deviceName: string;
      deviceType?: 'desktop' | 'mobile';
      trustToken?: string;
      source?: 'qr' | 'lan';
      isIos?: boolean;
    }
  | {
      type: 'AUTH_FAIL';
      reason: string;
    }
  | {
      type: 'PING';
    }
  | {
      type: 'PONG';
    }
  | {
      type: 'hello';
      deviceName: string;
    }
  | {
      type: 'file-start';
      id: string;
      name: string;
      size: number;
      mimeType: string;
      isZip: boolean;
      fileCount: number;
      totalChunks: number;
      chunkSize: number;
    }
  | {
      type: 'file-end';
      id: string;
    }
  | {
      type: 'file-cancel';
      id: string;
    }
  | {
      type: 'text';
      id: string;
      content: string;
      timestamp: number;
    }
  | {
      type: 'ping';
    }
  | {
      type: 'pong';
    };

export interface CompletedTransferPayload {
  fileName: string;
  direction: TransferDirection;
  size: number;
  mimeType: string;
  isZip: boolean;
  fileCount: number;
  roomId: string;
  peerDeviceName: string;
}

export interface SavedTransferRecord extends CompletedTransferPayload {
  id: string;
  ownerId: string;
  createdAtMs: number;
}

export type DeviceType = 'mobile' | 'tablet' | 'desktop';

export interface LanPeer {
  id: string;
  roomId: string;
  deviceId?: string;
  transportId?: string;
  deviceName: string;
  deviceType: DeviceType;
  isAvailable: boolean;
}

export interface IncomingPairRequest {
  fromId: string;
  fromName: string;
  fromType: DeviceType;
  roomId: string;
  deviceId?: string;
  transportId?: string;
}
