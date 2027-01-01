import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Copy,
  ExternalLink,
  Info,
  WifiOff,
  X,
} from 'lucide-react';
import { Header } from './components/Header';
import { PairedDevicesBar } from './components/PairedDevicesBar';
import { PairedDevicesPanel } from './components/PairedDevicesPanel';
import { ConnectionPanel } from './components/ConnectionPanel';
import { LanDiscoveryCard } from './components/LanDiscoveryCard';
import { DropzonePanel } from './components/DropzonePanel';
import { TransferList } from './components/TransferList';
import { QrScannerModal } from './components/QrScannerModal';
import { usePeerTransfer } from './hooks/usePeerTransfer';
import { useAuthHistory } from './hooks/useAuthHistory';
import { useLanDiscovery } from './hooks/useLanDiscovery';
import { useOnlineStatus } from './hooks/useOnlineStatus';
import { FIREBASE_PROJECT_ID } from './lib/firebase';
import { packFilesToZip } from './utils/fileScanner';
import { formatBytes, isIosDevice, isIosDeviceName } from './utils/format';
import type {
  IncomingPairRequest,
  LanPeer,
  PairedDevice,
  StagedBatch,
  ZipProgressState,
} from './types/transfer';

interface ToastState {
  id: number;
  message: string;
  tone: 'info' | 'success' | 'error';
}

const INITIAL_ZIP_STATE: ZipProgressState = {
  active: false,
  label: '',
  fileCount: 0,
  percent: 0,
  currentFile: '',
};

export default function App() {
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('tfnb-theme');
      if (saved === 'dark') return true;
      if (saved === 'light') return false;
      return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
    } catch {
      return false;
    }
  });

  const [autoDownload, setAutoDownload] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('tfnb-autodownload');
      return saved === null ? true : saved === 'true';
    } catch {
      return true;
    }
  });

  const [zipProgress, setZipProgress] = useState<ZipProgressState>(INITIAL_ZIP_STATE);
  const [stagedBatch, setStagedBatch] = useState<StagedBatch | null>(null);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [incomingRequest, setIncomingRequest] = useState<IncomingPairRequest | null>(null);
  const [offlineSendNotice, setOfflineSendNotice] = useState<PairedDevice | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isOnline = useOnlineStatus();

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    try {
      localStorage.setItem('tfnb-theme', darkMode ? 'dark' : 'light');
    } catch {
      // Ignore storage errors
    }
  }, [darkMode]);

  useEffect(() => {
    try {
      localStorage.setItem('tfnb-autodownload', String(autoDownload));
    } catch {
      // Ignore storage errors
    }
  }, [autoDownload]);

  const notify = useCallback((message: string, tone: 'info' | 'success' | 'error' = 'info') => {
    const id = Date.now();
    setToast({ id, message, tone });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    const duration = tone === 'error' ? 7500 : 3200;
    toastTimerRef.current = setTimeout(() => {
      setToast((prev) => (prev && prev.id === id ? null : prev));
    }, duration);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const {
    user,
    isSigningIn,
    authError,
    clearAuthError,
    savedRecords,
    isLoadingHistory,
    historyError,
    signInWithGoogle,
    signOutUser,
    recordCompletedTransfer,
    refreshHistory,
    deleteRecord,
    clearSavedHistory,
  } = useAuthHistory({ onNotify: notify });

  const {
    identity,
    dialPeerId,
    updateDeviceName,
    roomId,
    shareUrl,
    isHostMode,
    connectionState,
    remoteDeviceName,
    errorMessage,
    activities,
    pairedDevices,
    onlinePeerIds,
    connectingPeerIds,
    activePeerId,
    pairingSession,
    pendingAuthPrompt,
    incomingFilePrompt,
    acceptIncomingFile,
    rejectIncomingFile,
    duplicateTabWarning,
    dismissDuplicateTabWarning,
    startAddDevicePairing,
    cancelAddDevicePairing,
    pairWithQrPayload,
    approvePendingAuth,
    rejectPendingAuth,
    selectActivePeer,
    renamePairedDevice,
    togglePairedAutoAccept,
    removePaired,
    reconnectPeerNow,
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
  } = usePeerTransfer({
    autoDownload,
    onNotify: notify,
    onTransferCompleted: (payload) => {
      void recordCompletedTransfer(payload);
    },
  });

  const isConnected = connectionState === 'connected';
  const lanRoomId = dialPeerId || identity.deviceId;
  const pairedDevicesRef = useRef<PairedDevice[]>(pairedDevices);
  const onlinePeerIdsRef = useRef<string[]>(onlinePeerIds);

  useEffect(() => {
    pairedDevicesRef.current = pairedDevices;
  }, [pairedDevices]);

  useEffect(() => {
    onlinePeerIdsRef.current = onlinePeerIds;
  }, [onlinePeerIds]);

  const {
    status: discoveryStatus,
    transport: discoveryTransport,
    nearbyDevices,
    networkCodes,
    deviceName,
    setDeviceName,
    refresh: refreshDiscovery,
    sendPairRequest,
  } = useLanDiscovery({
    roomId: lanRoomId,
    canonicalDeviceId: identity.deviceId,
    isConnected,
    onIncomingPairRequest: (req) => {
      const canonicalId = req.deviceId || req.roomId;
      const liveTransportId = req.transportId || req.roomId;
      const pairedEntry = pairedDevicesRef.current.find((d) => d.peerId === canonicalId);
      const isManualIosPair =
        isIosDevice() ||
        pairedEntry?.isIos === true ||
        isIosDeviceName(pairedEntry?.name || req.fromName);
      if (pairedEntry && !isManualIosPair) {
        notifyPairedPeerSighting(canonicalId, liveTransportId);
        if (!onlinePeerIdsRef.current.includes(canonicalId)) {
          connectToRoom(liveTransportId, canonicalId);
        }
        return;
      }
      setIncomingRequest(req);
    },
  });

  // Immediately reconnect remembered devices (PC <-> iPhone) using their live reachable transportId
  // the instant they are spotted on the same Wi-Fi/LAN.
  useEffect(() => {
    for (const peer of nearbyDevices) {
      const canonicalId = peer.deviceId || peer.roomId;
      const liveTransportId = peer.transportId || peer.roomId;
      if (canonicalId) {
        notifyPairedPeerSighting(canonicalId, liveTransportId);
      }
    }
  }, [nearbyDevices, notifyPairedPeerSighting]);

  // Keep identity deviceName and LAN discovery name in sync
  const handleUpdateDeviceName = useCallback(
    (name: string) => {
      updateDeviceName(name);
      setDeviceName(name);
    },
    [setDeviceName, updateDeviceName]
  );

  const handleSelectLanPeer = useCallback(
    (peer: LanPeer) => {
      const canonicalId = peer.deviceId || peer.roomId;
      const liveTransportId = peer.transportId || peer.roomId;
      if (onlinePeerIds.includes(canonicalId)) return;
      notify(`Đang kết nối tới ${peer.deviceName}...`, 'info');
      sendPairRequest(peer.id);
      connectToRoom(liveTransportId, canonicalId);
    },
    [connectToRoom, notify, onlinePeerIds, sendPairRequest]
  );

  const handleAcceptPairRequest = useCallback(() => {
    if (!incomingRequest) return;
    const canonicalId = incomingRequest.deviceId || incomingRequest.roomId;
    const liveTransportId = incomingRequest.transportId || incomingRequest.roomId;
    connectToRoom(liveTransportId, canonicalId);
    setIncomingRequest(null);
  }, [connectToRoom, incomingRequest]);

  const handleCloseScanner = useCallback(() => {
    setScannerOpen(false);
  }, []);

  const handleScanPair = useCallback(
    (pairId: string, pin: string, transportId?: string) => {
      pairWithQrPayload(pairId, pin, transportId);
    },
    [pairWithQrPayload]
  );

  const handleScanRoom = useCallback(
    (scannedRoomId: string) => {
      notify(`Đã quét mã phòng ${scannedRoomId}, đang kết nối...`, 'info');
      connectToRoom(scannedRoomId);
    },
    [connectToRoom, notify]
  );

  useEffect(() => {
    if ((isConnected || pendingAuthPrompt) && incomingRequest) {
      setIncomingRequest(null);
    }
  }, [incomingRequest, isConnected, pendingAuthPrompt]);

  // Automatically clear in-memory guest history and revoke blob URLs when exiting the page
  useEffect(() => {
    const handleExit = () => {
      if (!user) {
        wipeAllSession();
      }
    };
    window.addEventListener('pagehide', handleExit);
    window.addEventListener('beforeunload', handleExit);
    return () => {
      window.removeEventListener('pagehide', handleExit);
      window.removeEventListener('beforeunload', handleExit);
    };
  }, [user, wipeAllSession]);

  const isTransferring = activities.some(
    (item) =>
      item.kind === 'file' && (item.status === 'transferring' || item.status === 'queued')
  );

  // Clear offline banner automatically once that device reconnects
  useEffect(() => {
    if (offlineSendNotice && onlinePeerIds.includes(offlineSendNotice.peerId)) {
      setOfflineSendNotice(null);
    }
  }, [offlineSendNotice, onlinePeerIds]);

  const handleOfflinePeerAttempt = useCallback(
    (device: PairedDevice) => {
      setOfflineSendNotice(device);
      notify(
        `Thiết bị ${device.name} đang ngoại tuyến. Hãy mở 2CDrop trên máy đó để nhận`,
        'info'
      );
    },
    [notify]
  );

  const zipAndSendBatch = useCallback(
    async (batch: StagedBatch, targetPeerId?: string | null) => {
      if (batch.files.length === 0) return;

      const label = batch.hasFolder
        ? `Đang đóng gói thư mục (${batch.files.length} file)...`
        : `Đang đóng gói ${batch.files.length} file thành ZIP...`;

      setZipProgress({
        active: true,
        label,
        fileCount: batch.files.length,
        percent: 0,
        currentFile: '',
      });

      try {
        const result = await packFilesToZip(
          batch.files,
          batch.rootFolderName,
          (percent, currentFile) => {
            setZipProgress((prev) => ({
              ...prev,
              percent,
              currentFile,
            }));
          }
        );

        setZipProgress(INITIAL_ZIP_STATE);
        setStagedBatch(null);

        if (targetPeerId) {
          sendFilesToPeer(targetPeerId, [
            {
              file: result.file,
              isZip: true,
              fileCount: result.fileCount,
            },
          ]);
        } else {
          sendFiles([
            {
              file: result.file,
              isZip: true,
              fileCount: result.fileCount,
            },
          ]);
        }
      } catch (err) {
        setZipProgress(INITIAL_ZIP_STATE);
        notify(
          err instanceof Error
            ? `Lỗi đóng gói ZIP: ${err.message}`
            : 'Không thể đóng gói thư mục thành ZIP.',
          'error'
        );
      }
    },
    [notify, sendFiles, sendFilesToPeer]
  );

  const handleSendBatchToPeer = useCallback(
    (targetPeerId: string, batch: StagedBatch) => {
      if (batch.files.length === 0) return;
      if (!onlinePeerIds.includes(targetPeerId)) {
        const target = pairedDevices.find((d) => d.peerId === targetPeerId);
        if (target) handleOfflinePeerAttempt(target);
        return;
      }

      if (batch.hasFolder) {
        void zipAndSendBatch(batch, targetPeerId);
        return;
      }

      sendFilesToPeer(
        targetPeerId,
        batch.files.map((item) => ({ file: item.file, isZip: false, fileCount: 1 }))
      );
      setStagedBatch(null);
    },
    [handleOfflinePeerAttempt, onlinePeerIds, pairedDevices, sendFilesToPeer, zipAndSendBatch]
  );

  // Global Ctrl + V instant paste send (images/screenshots, files, or text)
  useEffect(() => {
    const handlePaste = (e: ClipboardEvent) => {
      const targetEl = e.target as HTMLElement | null;
      const isEditable =
        targetEl &&
        (targetEl.tagName === 'INPUT' ||
          targetEl.tagName === 'TEXTAREA' ||
          targetEl.isContentEditable);

      const clipboard = e.clipboardData;
      if (!clipboard) return;

      const items = Array.from(clipboard.items || []);
      const pastedFiles: File[] = [];
      for (const item of items) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) {
            if (/^image\//i.test(f.type) && (!f.name || f.name === 'image.png')) {
              const stamp = new Date();
              const pad = (n: number) => String(n).padStart(2, '0');
              const ext = f.type.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
              const renamed = new File(
                [f],
                `anh-chup-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}.${ext}`,
                { type: f.type, lastModified: Date.now() }
              );
              pastedFiles.push(renamed);
            } else {
              pastedFiles.push(f);
            }
          }
        }
      }

      // Allow normal paste inside text inputs when no file/image is pasted
      if (isEditable && pastedFiles.length === 0) return;

      // Determine target peer: active online peer, or the sole online peer
      const targetPeerId =
        activePeerId && onlinePeerIds.includes(activePeerId)
          ? activePeerId
          : onlinePeerIds.length === 1
            ? onlinePeerIds[0]
            : null;

      if (!targetPeerId) return;

      const targetName =
        pairedDevices.find((d) => d.peerId === targetPeerId)?.name ||
        remoteDeviceName ||
        'thiết bị đang nối';

      if (pastedFiles.length > 0) {
        e.preventDefault();
        sendFilesToPeer(
          targetPeerId,
          pastedFiles.map((file) => ({ file, isZip: false, fileCount: 1 }))
        );
        notify(
          pastedFiles.length === 1
            ? `Đang gửi nhanh ${pastedFiles[0].name} tới ${targetName}`
            : `Đang gửi nhanh ${pastedFiles.length} file tới ${targetName}`,
          'info'
        );
        return;
      }

      const pastedText = clipboard.getData('text/plain').trim();
      if (pastedText && !isEditable) {
        e.preventDefault();
        const ok = sendTextToPeer(targetPeerId, pastedText);
        if (ok) {
          notify(`Đã gửi nhanh văn bản tới ${targetName}`, 'success');
        }
      }
    };

    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [
    activePeerId,
    notify,
    onlinePeerIds,
    pairedDevices,
    remoteDeviceName,
    sendFilesToPeer,
    sendTextToPeer,
  ]);

  const handleDirectBatch = useCallback(
    (batch: StagedBatch) => {
      if (!isConnected) {
        setStagedBatch(batch);
        notify('Hãy kết nối hai thiết bị trước khi gửi.', 'info');
        return;
      }

      if (batch.hasFolder) {
        void zipAndSendBatch(batch);
        return;
      }

      sendFiles(batch.files.map((item) => ({ file: item.file, isZip: false, fileCount: 1 })));
      setStagedBatch(null);
    },
    [isConnected, notify, sendFiles, zipAndSendBatch]
  );

  const handleSendStagedIndividual = useCallback(() => {
    if (!stagedBatch) return;
    if (!isConnected) {
      notify('Hãy kết nối hai thiết bị trước khi gửi.', 'error');
      return;
    }
    sendFiles(stagedBatch.files.map((item) => ({ file: item.file, isZip: false, fileCount: 1 })));
    setStagedBatch(null);
  }, [isConnected, notify, sendFiles, stagedBatch]);

  const handleSendStagedAsZip = useCallback(() => {
    if (!stagedBatch) return;
    if (!isConnected) {
      notify('Hãy kết nối hai thiết bị trước khi gửi.', 'error');
      return;
    }
    void zipAndSendBatch(stagedBatch);
  }, [isConnected, notify, stagedBatch, zipAndSendBatch]);

  return (
    <div className="min-h-screen flex flex-col bg-[#F7F7F5] dark:bg-[#0B0E14] text-[#111827] dark:text-[#F3F4F6] transition-colors">
      <Header
        connectionState={connectionState}
        isZipping={zipProgress.active}
        isTransferring={isTransferring}
        darkMode={darkMode}
        user={user}
        isSigningIn={isSigningIn}
        onToggleTheme={() => setDarkMode((prev) => !prev)}
        onSignIn={() => void signInWithGoogle()}
        onSignOut={() => void signOutUser()}
      />

      {!isOnline && (
        <div className="bg-amber-500 text-white text-xs font-medium py-2 px-4 flex items-center justify-center gap-2">
          <WifiOff className="w-3.5 h-3.5 shrink-0" />
          <span>Bạn đang ngoại tuyến — giao diện vẫn mở được từ bộ nhớ đệm.</span>
        </div>
      )}

      <main className="flex-1 w-full max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
        {/* Persistent Google Sign-In Error Diagnostic Banner */}
        {authError && !user && (
          <div className="mb-6 rounded-2xl border border-rose-200 dark:border-rose-900/70 bg-rose-50/90 dark:bg-rose-950/40 px-4 py-3.5 flex flex-col gap-3">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5 text-sm text-rose-900 dark:text-rose-100">
                <AlertCircle className="w-5 h-5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <div className="font-semibold">
                    Đăng nhập Google chưa thành công{' '}
                    <span className="font-mono text-xs font-normal text-rose-700 dark:text-rose-300">
                      ({authError.code})
                    </span>
                  </div>
                  <p className="text-xs sm:text-sm text-rose-800 dark:text-rose-200 leading-relaxed">
                    {authError.message}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={clearAuthError}
                aria-label="Đóng thông báo lỗi"
                className="p-1 rounded-lg text-rose-500 hover:bg-rose-100 dark:hover:bg-rose-900/40 cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2 pl-7">
              {authError.needsDomainAuthorization && authError.hostname && (
                <>
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(authError.hostname);
                        notify(`Đã sao chép tên miền: ${authError.hostname}`, 'success');
                      } catch {
                        notify(authError.hostname, 'info');
                      }
                    }}
                    className="min-h-[36px] px-3 inline-flex items-center gap-1.5 rounded-lg bg-white dark:bg-[#121721] border border-rose-200 dark:border-rose-800 text-xs font-medium text-rose-800 dark:text-rose-200 hover:bg-rose-100/60 dark:hover:bg-rose-900/30 cursor-pointer"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    Chép tên miền: <span className="font-mono">{authError.hostname}</span>
                  </button>
                  <a
                    href={`https://console.firebase.google.com/project/${FIREBASE_PROJECT_ID}/authentication/settings`}
                    target="_blank"
                    rel="noreferrer"
                    className="min-h-[36px] px-3 inline-flex items-center gap-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-medium cursor-pointer"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    Mở Firebase Authorized domains
                  </a>
                </>
              )}
              <button
                type="button"
                onClick={() => void signInWithGoogle()}
                className="min-h-[36px] px-3 inline-flex items-center gap-1.5 rounded-lg bg-white dark:bg-[#121721] border border-rose-200 dark:border-rose-800 text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
              >
                Thử đăng nhập lại
              </button>
            </div>
          </div>
        )}

        {/* Duplicate Tab Warning (BroadcastChannel '2cdrop_tab_lock') */}
        {duplicateTabWarning && (
          <div className="mb-5 rounded-2xl border border-amber-300 dark:border-amber-800/80 bg-amber-50/90 dark:bg-amber-950/40 px-4 py-3 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 text-xs sm:text-sm text-amber-900 dark:text-amber-100">
              <AlertCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <span>
                Bạn đang mở 2 tab trên cùng trình duyệt — hãy đóng bớt 1 tab để tránh xung đột định danh kết nối.
              </span>
            </div>
            <button
              type="button"
              onClick={dismissDuplicateTabWarning}
              aria-label="Đóng cảnh báo tab trùng"
              className="p-1 rounded-lg text-amber-700 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/40 cursor-pointer shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Untrusted or Mismatched AUTH_HELLO Manual Approval Banner */}
        {pendingAuthPrompt && (
          <div className="mb-5 rounded-2xl border border-amber-300 dark:border-amber-800 bg-amber-50/90 dark:bg-amber-950/40 px-4 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="text-sm text-amber-950 dark:text-amber-100">
              <strong className="font-semibold">{pendingAuthPrompt.deviceName}</strong>{' '}
              {pendingAuthPrompt.reason === 'token_mismatch'
                ? 'có mã xác thực không khớp với thiết bị đã lưu.'
                : 'chưa được ghép đôi trước đó muốn kết nối tới bạn.'}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={approvePendingAuth}
                className="min-h-[38px] px-4 rounded-lg bg-[#0F62FE] dark:bg-[#4589FF] hover:bg-[#0353E9] text-white text-xs font-medium cursor-pointer"
              >
                Chấp nhận
              </button>
              <button
                type="button"
                onClick={rejectPendingAuth}
                className="min-h-[38px] px-3 rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-[#121721] text-xs font-medium text-amber-900 dark:text-amber-200 cursor-pointer"
              >
                Chặn
              </button>
            </div>
          </div>
        )}

        {/* Incoming Pair Request Banner (hidden when direct AUTH_HELLO approval banner is active) */}
        {incomingRequest && !isConnected && !pendingAuthPrompt && (
          <div className="mb-6 rounded-2xl border border-[#0F62FE]/40 dark:border-[#4589FF]/50 bg-[#0F62FE]/5 dark:bg-[#4589FF]/10 px-4 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="text-sm text-slate-900 dark:text-slate-100">
              <strong className="font-semibold">{incomingRequest.fromName}</strong> trong cùng mạng Wi-Fi muốn kết nối với bạn (Phòng{' '}
              <span className="font-mono">{incomingRequest.roomId}</span>).
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleAcceptPairRequest}
                className="min-h-[38px] px-4 rounded-lg bg-[#0F62FE] dark:bg-[#4589FF] hover:bg-[#0353E9] text-white text-xs font-medium transition-colors cursor-pointer"
              >
                Chấp nhận
              </button>
              <button
                type="button"
                onClick={() => setIncomingRequest(null)}
                className="min-h-[38px] px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#121721] text-xs font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
              >
                Bỏ qua
              </button>
            </div>
          </div>
        )}

        {/* Prominent Paired Devices Hero Strip (Top of Page) */}
        <PairedDevicesBar
          pairedDevices={pairedDevices}
          onlinePeerIds={onlinePeerIds}
          connectingPeerIds={connectingPeerIds}
          activePeerId={activePeerId}
          onSelectPeer={selectActivePeer}
          onRenamePeer={renamePairedDevice}
          onToggleAutoAccept={togglePairedAutoAccept}
          onRemovePeer={removePaired}
          onReconnectPeer={reconnectPeerNow}
          onSendBatchToPeer={handleSendBatchToPeer}
          onOfflineAttempt={handleOfflinePeerAttempt}
        />

        {/* Offline Target Device Notice with Instant Retry */}
        {offlineSendNotice && (
          <div className="mb-6 rounded-2xl border border-amber-300 dark:border-amber-800 bg-amber-50/90 dark:bg-amber-950/40 px-4 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-2.5 text-sm text-amber-950 dark:text-amber-100">
              <AlertCircle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <span>
                Thiết bị <strong className="font-semibold">{offlineSendNotice.name}</strong> đang ngoại tuyến. Hãy mở 2CDrop trên máy đó để nhận.
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  reconnectPeerNow(offlineSendNotice.peerId);
                  notify(`Đang thử kết nối lại với ${offlineSendNotice.name}...`, 'info');
                }}
                className="min-h-[38px] px-4 rounded-lg bg-[#0F62FE] dark:bg-[#4589FF] hover:bg-[#0353E9] text-white text-xs font-medium cursor-pointer"
              >
                Thử kết nối lại ngay
              </button>
              <button
                type="button"
                onClick={() => setOfflineSendNotice(null)}
                aria-label="Đóng thông báo"
                className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-[#121721] text-amber-900 dark:text-amber-200 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}

        {/* Incoming File Consent Dialog Banner (shown only when autoAccept is disabled for sender) */}
        {incomingFilePrompt && (
          <div className="mb-6 rounded-2xl border border-[#0F62FE]/45 dark:border-[#4589FF]/50 bg-[#0F62FE]/[0.06] dark:bg-[#4589FF]/[0.12] px-4 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
            <div className="text-sm text-slate-900 dark:text-slate-100 leading-relaxed">
              <strong className="font-semibold">{incomingFilePrompt.senderName}</strong> muốn gửi{' '}
              <strong className="font-semibold">{incomingFilePrompt.fileName}</strong>{' '}
              <span className="font-mono text-xs text-slate-600 dark:text-slate-300">
                ({formatBytes(incomingFilePrompt.size)}
                {incomingFilePrompt.isZip && incomingFilePrompt.fileCount > 1
                  ? ` · ${incomingFilePrompt.fileCount} file`
                  : ''}
                )
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => acceptIncomingFile(incomingFilePrompt.id)}
                className="min-h-[38px] px-4 rounded-lg bg-[#0F62FE] dark:bg-[#4589FF] hover:bg-[#0353E9] text-white text-xs font-medium cursor-pointer"
              >
                Chấp nhận
              </button>
              <button
                type="button"
                onClick={() => rejectIncomingFile(incomingFilePrompt.id)}
                className="min-h-[38px] px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#121721] text-xs font-medium text-slate-700 dark:text-slate-200 cursor-pointer"
              >
                Từ chối
              </button>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left Column: Persistent Pairing + Quick Connection + LAN Discovery */}
          <div className="lg:col-span-4 flex flex-col gap-6 lg:sticky lg:top-24">
            <PairedDevicesPanel
              identity={identity}
              hasPairedDevices={pairedDevices.length > 0}
              hasAutoReconnectDevices={
                !isIosDevice() &&
                pairedDevices.some((d) => !(d.isIos === true || isIosDeviceName(d.name)))
              }
              hasOnlinePeer={onlinePeerIds.length > 0}
              pairingSession={pairingSession}
              onUpdateDeviceName={handleUpdateDeviceName}
              onStartPairing={startAddDevicePairing}
              onCancelPairing={cancelAddDevicePairing}
              onOpenScanner={() => setScannerOpen(true)}
              onCopySuccess={(label) => notify(label, 'success')}
            />

            <ConnectionPanel
              roomId={roomId}
              shareUrl={shareUrl}
              isHostMode={isHostMode}
              connectionState={connectionState}
              remoteDeviceName={remoteDeviceName}
              errorMessage={errorMessage}
              autoDownload={autoDownload}
              onToggleAutoDownload={() => setAutoDownload((prev) => !prev)}
              onConnectRoom={connectToRoom}
              onRegenerateRoom={regenerateRoom}
              onDisconnect={disconnectCurrent}
              onOpenScanner={() => setScannerOpen(true)}
              onCopySuccess={(label) => notify(label, 'success')}
            />

            <LanDiscoveryCard
              status={discoveryStatus}
              transport={discoveryTransport}
              peers={nearbyDevices}
              networkCodes={networkCodes}
              deviceName={deviceName}
              activeRoomId={lanRoomId}
              onlinePeerIds={onlinePeerIds}
              isConnected={isConnected}
              onChangeDeviceName={handleUpdateDeviceName}
              onRefresh={refreshDiscovery}
              onSelectPeer={handleSelectLanPeer}
            />
          </div>

          {/* Right Column: Dropzone + Live Transfer History */}
          <div className="lg:col-span-8 flex flex-col gap-6">
            <DropzonePanel
              isConnected={isConnected}
              zipProgress={zipProgress}
              stagedBatch={stagedBatch}
              onStageBatch={setStagedBatch}
              onClearStaged={() => setStagedBatch(null)}
              onSendStagedIndividual={handleSendStagedIndividual}
              onSendStagedAsZip={handleSendStagedAsZip}
              onDirectFilesDroppedOrPicked={handleDirectBatch}
              onSendText={sendTextMessage}
            />

            <TransferList
              items={activities}
              user={user}
              isSigningIn={isSigningIn}
              savedRecords={savedRecords}
              isLoadingHistory={isLoadingHistory}
              historyError={historyError}
              onCancelTransfer={cancelTransfer}
              onClearHistory={clearHistory}
              onCopySuccess={(label) => notify(label, 'success')}
              onSignIn={() => void signInWithGoogle()}
              onRefreshSaved={() => void refreshHistory()}
              onDeleteSaved={(id) => void deleteRecord(id)}
              onClearSaved={() => void clearSavedHistory()}
            />
          </div>
        </div>
      </main>

      <footer className="max-w-6xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-5 text-center text-xs text-slate-500 dark:text-slate-400">
        {user
          ? 'Truyền trực tiếp qua WebRTC · Chỉ lưu tên tệp, dung lượng và ngày giờ vào tài khoản Google của bạn'
          : 'Truyền trực tiếp qua WebRTC · Không bắt buộc đăng nhập · Lịch sử tự động xóa khi thoát trang'}
      </footer>

      <QrScannerModal
        open={scannerOpen}
        onClose={handleCloseScanner}
        onScanPair={handleScanPair}
        onScanRoom={handleScanRoom}
      />

      {/* Toast Notification */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 w-[calc(100%-2rem)] max-w-sm"
        >
          <div
            className={`flex items-center gap-2.5 px-4 py-3 rounded-xl border shadow-lg text-sm font-medium backdrop-blur-md ${
              toast.tone === 'success'
                ? 'bg-emerald-50/95 dark:bg-emerald-950/95 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-100'
                : toast.tone === 'error'
                  ? 'bg-rose-50/95 dark:bg-rose-950/95 border-rose-200 dark:border-rose-800 text-rose-900 dark:text-rose-100'
                  : 'bg-white/95 dark:bg-[#121721]/95 border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100'
            }`}
          >
            {toast.tone === 'success' && (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            )}
            {toast.tone === 'error' && (
              <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
            )}
            {toast.tone === 'info' && (
              <Info className="w-4 h-4 text-[#0F62FE] dark:text-[#4589FF] shrink-0" />
            )}
            <span className="flex-1 break-words leading-snug">{toast.message}</span>
            <button
              type="button"
              onClick={() => setToast(null)}
              aria-label="Đóng thông báo"
              className="p-0.5 opacity-60 hover:opacity-100 cursor-pointer shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
