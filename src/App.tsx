import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Info, AlertCircle, X } from 'lucide-react';
import { Header } from './components/Header';
import { ConnectionPanel } from './components/ConnectionPanel';
import { DropzonePanel } from './components/DropzonePanel';
import { TransferList } from './components/TransferList';
import { usePeerTransfer } from './hooks/usePeerTransfer';
import { useAuthHistory } from './hooks/useAuthHistory';
import { packFilesToZip } from './utils/fileScanner';
import type { StagedBatch, ZipProgressState } from './types/transfer';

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
  const [toast, setToast] = useState<ToastState | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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
    toastTimerRef.current = setTimeout(() => {
      setToast((prev) => (prev && prev.id === id ? null : prev));
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const {
    user,
    isSigningIn,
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
    roomId,
    shareUrl,
    isHostMode,
    connectionState,
    remoteDeviceName,
    errorMessage,
    activities,
    connectToRoom,
    disconnectCurrent,
    regenerateRoom,
    sendFiles,
    sendTextMessage,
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

  const isConnected = connectionState === 'connected';
  const isTransferring = activities.some(
    (item) =>
      item.kind === 'file' && (item.status === 'transferring' || item.status === 'queued')
  );

  const zipAndSendBatch = useCallback(
    async (batch: StagedBatch) => {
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

        sendFiles([
          {
            file: result.file,
            isZip: true,
            fileCount: result.fileCount,
          },
        ]);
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
    [notify, sendFiles]
  );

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

      <main className="flex-1 w-full max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left Column: Pairing & Connection */}
          <div className="lg:col-span-4 lg:sticky lg:top-24">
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
              onCopySuccess={(label) => notify(label, 'success')}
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
            <span className="flex-1 truncate">{toast.message}</span>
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
