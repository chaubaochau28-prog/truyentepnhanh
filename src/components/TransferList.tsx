import { useState } from 'react';
import {
  AlertCircle,
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  Clock,
  Cloud,
  Copy,
  Download,
  FileArchive,
  FileImage,
  FileText,
  Film,
  Inbox,
  Loader2,
  Music,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import type {
  ActivityItem,
  FileTransferItem,
  FilterTab,
  SavedTransferRecord,
  TextMessageItem,
} from '../types/transfer';
import {
  formatBytes,
  formatClock,
  formatDateTime,
  formatEta,
  formatSpeed,
  isImageMime,
  triggerFileDownload,
} from '../utils/format';

interface TransferListProps {
  items: ActivityItem[];
  user: User | null;
  isSigningIn: boolean;
  savedRecords: SavedTransferRecord[];
  isLoadingHistory: boolean;
  historyError: string | null;
  onCancelTransfer: (id: string) => void;
  onClearHistory: () => void;
  onCopySuccess: (label: string) => void;
  onSignIn: () => void;
  onRefreshSaved: () => void;
  onDeleteSaved: (id: string) => void;
  onClearSaved: () => void;
}

type HistoryViewMode = 'session' | 'saved';

function FileIcon({ isZip, mimeType, name }: { isZip?: boolean; mimeType: string; name: string }) {
  if (isZip || name.toLowerCase().endsWith('.zip')) {
    return <FileArchive className="w-5 h-5" />;
  }
  if (isImageMime(mimeType, name)) {
    return <FileImage className="w-5 h-5" />;
  }
  if (mimeType.startsWith('video/') || /\.(mp4|mov|mkv|webm|avi)$/i.test(name)) {
    return <Film className="w-5 h-5" />;
  }
  if (mimeType.startsWith('audio/') || /\.(mp3|wav|m4a|flac|ogg)$/i.test(name)) {
    return <Music className="w-5 h-5" />;
  }
  return <FileText className="w-5 h-5" />;
}

export function TransferList({
  items,
  user,
  isSigningIn,
  savedRecords,
  isLoadingHistory,
  historyError,
  onCancelTransfer,
  onClearHistory,
  onCopySuccess,
  onSignIn,
  onRefreshSaved,
  onDeleteSaved,
  onClearSaved,
}: TransferListProps) {
  const [viewMode, setViewMode] = useState<HistoryViewMode>('session');
  const [filter, setFilter] = useState<FilterTab>('all');
  const [savedSearch, setSavedSearch] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // When user signs out while viewing saved history, fall back cleanly to current session
  const activeView: HistoryViewMode = user ? viewMode : 'session';

  const fileCount = items.filter((i) => i.kind === 'file').length;
  const textCount = items.filter((i) => i.kind === 'text').length;

  const filteredSession = items.filter((item) => {
    if (filter === 'files') return item.kind === 'file';
    if (filter === 'text') return item.kind === 'text';
    return true;
  });

  const normalizedSearch = savedSearch.trim().toLowerCase();
  const filteredSaved = normalizedSearch
    ? savedRecords.filter(
        (rec) =>
          rec.fileName.toLowerCase().includes(normalizedSearch) ||
          rec.peerDeviceName.toLowerCase().includes(normalizedSearch) ||
          rec.roomId.toLowerCase().includes(normalizedSearch)
      )
    : savedRecords;

  const handleCopyText = async (item: TextMessageItem) => {
    try {
      await navigator.clipboard.writeText(item.content);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = item.content;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    }
    setCopiedId(item.id);
    onCopySuccess('Đã sao chép văn bản');
    setTimeout(() => {
      setCopiedId((prev) => (prev === item.id ? null : prev));
    }, 1800);
  };

  const hasClearableSession = items.some(
    (item) =>
      item.kind === 'text' ||
      (item.status !== 'queued' && item.status !== 'transferring')
  );

  return (
    <section
      aria-label="Hoạt động truyền nhận"
      className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 sm:p-6 flex flex-col gap-4"
    >
      {/* Top Mode Switcher & Title */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3 flex-wrap">
          {user ? (
            <div
              className="inline-flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-[#0B0E14]"
              role="tablist"
              aria-label="Chế độ xem lịch sử"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeView === 'session'}
                onClick={() => setViewMode('session')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap tabular-nums cursor-pointer ${
                  activeView === 'session'
                    ? 'bg-white dark:bg-[#121721] text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                Phiên hiện tại ({items.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeView === 'saved'}
                onClick={() => setViewMode('saved')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap tabular-nums inline-flex items-center gap-1.5 cursor-pointer ${
                  activeView === 'saved'
                    ? 'bg-white dark:bg-[#121721] text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                <Cloud className="w-3.5 h-3.5" />
                Lịch sử đã lưu ({savedRecords.length})
              </button>
            </div>
          ) : (
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Phiên truyền nhận hiện tại
            </h2>
          )}

          {activeView === 'session' && hasClearableSession && (
            <button
              type="button"
              onClick={onClearHistory}
              className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-rose-600 dark:text-slate-400 dark:hover:text-rose-400 transition-colors cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Xóa phiên
            </button>
          )}
        </div>

        {/* Right contextual controls */}
        {activeView === 'session' ? (
          <div
            className="inline-flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-[#0B0E14] self-start sm:self-auto"
            role="tablist"
            aria-label="Lọc hoạt động phiên"
          >
            {(
              [
                { key: 'all', label: `Tất cả (${items.length})` },
                { key: 'files', label: `Tệp tin (${fileCount})` },
                { key: 'text', label: `Tin nhắn (${textCount})` },
              ] as const
            ).map((tab) => (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={filter === tab.key}
                onClick={() => setFilter(tab.key)}
                className={`px-2.5 sm:px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap tabular-nums cursor-pointer ${
                  filter === tab.key
                    ? 'bg-white dark:bg-[#121721] text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        ) : (
          <div className="flex items-center gap-2 self-start sm:self-auto">
            <button
              type="button"
              onClick={onRefreshSaved}
              disabled={isLoadingHistory}
              aria-label="Làm mới lịch sử"
              className="min-h-[34px] px-2.5 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-200 disabled:opacity-50 transition-colors cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoadingHistory ? 'animate-spin' : ''}`} />
              Làm mới
            </button>
            {savedRecords.length > 0 && (
              <button
                type="button"
                onClick={onClearSaved}
                className="min-h-[34px] px-2.5 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 hover:text-rose-600 dark:hover:text-rose-400 hover:border-rose-200 dark:hover:border-rose-900 text-xs font-medium text-slate-700 dark:text-slate-200 transition-colors cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Xóa hết
              </button>
            )}
          </div>
        )}
      </div>

      {/* Gentle Optional Google Sign-In Encouragement for Guests */}
      {!user && (
        <div className="rounded-xl border border-slate-200/90 dark:border-slate-800 bg-slate-50/80 dark:bg-[#0B0E14]/60 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <Clock className="w-4 h-4 text-[#0F62FE] dark:text-[#4589FF] shrink-0 mt-0.5" />
            <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              <strong className="font-semibold text-slate-800 dark:text-slate-100">
                Chế độ khách (không cần đăng nhập):
              </strong>{' '}
              Lịch sử phiên này sẽ tự động xóa khi bạn thoát trang. Đăng nhập Google nếu muốn lưu lại ngày giờ gửi/nhận file &amp; thư mục.
            </p>
          </div>
          <button
            type="button"
            onClick={onSignIn}
            disabled={isSigningIn}
            className="min-h-[36px] px-3.5 inline-flex items-center justify-center gap-2 rounded-lg bg-[#0F62FE] dark:bg-[#4589FF] hover:bg-[#0353E9] dark:hover:bg-[#5E9CFF] disabled:opacity-60 text-white text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {isSigningIn && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            Đăng nhập Google
          </button>
        </div>
      )}

      {/* VIEW 1: Current Live Session */}
      {activeView === 'session' ? (
        filteredSession.length === 0 ? (
          <div className="py-12 px-4 flex flex-col items-center justify-center text-center gap-2.5 text-slate-500 dark:text-slate-400">
            <div className="w-11 h-11 rounded-2xl bg-slate-100 dark:bg-slate-800/70 flex items-center justify-center">
              <Inbox className="w-5 h-5" />
            </div>
            <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
              {filter === 'text'
                ? 'Chưa có tin nhắn nào'
                : filter === 'files'
                  ? 'Chưa có tệp nào được gửi hoặc nhận'
                  : 'Chưa có hoạt động nào trong phiên này'}
            </p>
            <p className="text-xs max-w-xs">
              {user
                ? 'File và thư mục truyền xong sẽ tự động ghi nhận ngày giờ vào mục Lịch sử đã lưu.'
                : 'Mọi file, thư mục ZIP và tin nhắn truyền trong phiên sẽ hiển thị tại đây và tự động xóa khi thoát.'}
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800/80">
            {filteredSession.map((item) => {
              if (item.kind === 'text') {
                const isSent = item.direction === 'send';
                const isCopied = copiedId === item.id;
                return (
                  <li key={item.id} className="py-3.5 first:pt-1 last:pb-1 flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                        {isSent ? (
                          <ArrowUpRight className="w-3.5 h-3.5 text-[#0F62FE] dark:text-[#4589FF]" />
                        ) : (
                          <ArrowDownLeft className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                        )}
                        <span className="font-medium text-slate-700 dark:text-slate-300">
                          {isSent ? 'Đã gửi văn bản' : 'Đã nhận văn bản'}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">{formatClock(item.timestamp)}</span>
                      </div>

                      <button
                        type="button"
                        onClick={() => handleCopyText(item)}
                        className="min-h-[34px] px-2.5 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        {isCopied ? (
                          <>
                            <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                            Đã sao chép
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" />
                            Copy
                          </>
                        )}
                      </button>
                    </div>

                    <p className="text-sm text-slate-900 dark:text-slate-100 whitespace-pre-wrap break-words rounded-xl bg-slate-50 dark:bg-[#0B0E14] px-3.5 py-2.5">
                      {item.content}
                    </p>
                  </li>
                );
              }

              // File Transfer Row
              const fileItem: FileTransferItem = item;
              const isSent = fileItem.direction === 'send';
              const isActive = fileItem.status === 'transferring' || fileItem.status === 'queued';
              const isDone = fileItem.status === 'completed';
              const isError = fileItem.status === 'error';
              const isCancelled = fileItem.status === 'cancelled';
              const canPreviewImage =
                isDone && fileItem.blobUrl && isImageMime(fileItem.mimeType, fileItem.name);

              return (
                <li key={fileItem.id} className="py-4 first:pt-1 last:pb-1 flex flex-col gap-2.5">
                  <div className="flex items-start gap-3">
                    {canPreviewImage ? (
                      <img
                        src={fileItem.blobUrl}
                        alt={fileItem.name}
                        className="w-11 h-11 rounded-xl object-cover border border-slate-200 dark:border-slate-700 shrink-0"
                      />
                    ) : (
                      <div
                        className={`w-11 h-11 rounded-xl flex items-center justify-center shrink-0 ${
                          isDone
                            ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400'
                            : isError || isCancelled
                              ? 'bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400'
                              : 'bg-slate-100 dark:bg-slate-800/80 text-slate-700 dark:text-slate-200'
                        }`}
                      >
                        <FileIcon
                          isZip={fileItem.isZip}
                          mimeType={fileItem.mimeType}
                          name={fileItem.name}
                        />
                      </div>
                    )}

                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                          {fileItem.name}
                        </p>

                        {isActive && (
                          <button
                            type="button"
                            onClick={() => onCancelTransfer(fileItem.id)}
                            aria-label={`Hủy ${fileItem.name}`}
                            className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
                          >
                            <X className="w-4 h-4" />
                          </button>
                        )}

                        {isDone && fileItem.direction === 'receive' && fileItem.blobUrl && (
                          <button
                            type="button"
                            onClick={() => triggerFileDownload(fileItem.blobUrl!, fileItem.name)}
                            className="min-h-[36px] px-3 inline-flex items-center gap-1.5 rounded-lg bg-[#0F62FE] dark:bg-[#4589FF] hover:bg-[#0353E9] dark:hover:bg-[#5E9CFF] text-white text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                            Tải về
                          </button>
                        )}
                      </div>

                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                        <span className="inline-flex items-center gap-1">
                          {isSent ? (
                            <ArrowUpRight className="w-3 h-3 text-[#0F62FE] dark:text-[#4589FF]" />
                          ) : (
                            <ArrowDownLeft className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                          )}
                          {isSent ? 'Gửi đi' : 'Nhận về'}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono">{formatBytes(fileItem.size)}</span>
                        {fileItem.isZip && fileItem.fileCount && fileItem.fileCount > 1 && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{fileItem.fileCount} file trong ZIP</span>
                          </>
                        )}
                        <span aria-hidden="true">·</span>
                        {fileItem.status === 'queued' && <span>Đang chờ lượt...</span>}
                        {fileItem.status === 'transferring' && (
                          <span className="font-mono text-[#0F62FE] dark:text-[#60A5FA]">
                            {Math.round(fileItem.progress)}% · {formatSpeed(fileItem.speedBps)} · còn{' '}
                            {formatEta(fileItem.etaSeconds)}
                          </span>
                        )}
                        {isDone && (
                          <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                            Hoàn tất
                            {fileItem.completedAt ? ` · ${formatClock(fileItem.completedAt)}` : ''}
                            {fileItem.speedBps > 0 ? ` · ${formatSpeed(fileItem.speedBps)}` : ''}
                          </span>
                        )}
                        {isCancelled && (
                          <span className="text-slate-500 dark:text-slate-400">
                            {fileItem.errorMessage || 'Đã hủy'}
                          </span>
                        )}
                        {isError && (
                          <span className="inline-flex items-center gap-1 text-rose-600 dark:text-rose-400">
                            <AlertCircle className="w-3 h-3" />
                            {fileItem.errorMessage || 'Lỗi truyền'}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {isActive && (
                    <div className="w-full h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                      <div
                        className="h-full bg-[#0F62FE] dark:bg-[#4589FF] transition-transform duration-100 ease-out origin-left"
                        style={{
                          transform: `scaleX(${Math.max(0.01, Math.min(1, fileItem.progress / 100))})`,
                        }}
                      />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )
      ) : (
        /* VIEW 2: Saved Cloud History (Google Account) */
        <div className="flex flex-col gap-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div className="relative flex-1 max-w-sm">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={savedSearch}
                onChange={(e) => setSavedSearch(e.target.value)}
                placeholder="Tìm theo tên file, thiết bị, mã phòng..."
                className="w-full min-h-[38px] pl-9 pr-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0E14] text-xs sm:text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400"
              />
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Chỉ lưu tên tệp, dung lượng và ngày giờ — không lưu nội dung tệp.
            </p>
          </div>

          {historyError && (
            <div className="rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/60 px-3 py-2.5 text-xs text-rose-700 dark:text-rose-300 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{historyError}</span>
            </div>
          )}

          {isLoadingHistory ? (
            <div className="py-10 flex items-center justify-center gap-2 text-sm text-slate-500 dark:text-slate-400">
              <Loader2 className="w-4 h-4 animate-spin text-[#0F62FE] dark:text-[#4589FF]" />
              <span>Đang tải lịch sử đã lưu...</span>
            </div>
          ) : filteredSaved.length === 0 ? (
            <div className="py-10 px-4 flex flex-col items-center justify-center text-center gap-2 text-slate-500 dark:text-slate-400">
              <div className="w-11 h-11 rounded-2xl bg-slate-100 dark:bg-slate-800/70 flex items-center justify-center">
                <Clock className="w-5 h-5" />
              </div>
              <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
                {normalizedSearch
                  ? 'Không tìm thấy tệp phù hợp'
                  : 'Chưa có lịch sử gửi/nhận được lưu'}
              </p>
              <p className="text-xs max-w-xs">
                {normalizedSearch
                  ? 'Thử nhập từ khóa khác để tìm kiếm.'
                  : 'Mỗi khi bạn gửi hoặc nhận xong file/thư mục lúc đang đăng nhập Google, ngày giờ sẽ tự động lưu tại đây.'}
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-slate-100 dark:divide-slate-800/80">
              {filteredSaved.map((rec) => {
                const isSent = rec.direction === 'send';
                return (
                  <li key={rec.id} className="py-3.5 first:pt-1 last:pb-1 flex items-start gap-3">
                    <div
                      className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                        rec.isZip
                          ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400'
                          : isSent
                            ? 'bg-[#0F62FE]/10 dark:bg-[#4589FF]/15 text-[#0F62FE] dark:text-[#60A5FA]'
                            : 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400'
                      }`}
                    >
                      <FileIcon isZip={rec.isZip} mimeType={rec.mimeType} name={rec.fileName} />
                    </div>

                    <div className="flex-1 min-w-0">
                      <div className="flex items-start justify-between gap-2">
                        <p className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                          {rec.fileName}
                        </p>
                        <button
                          type="button"
                          onClick={() => onDeleteSaved(rec.id)}
                          aria-label={`Xóa ${rec.fileName} khỏi lịch sử`}
                          className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>

                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                        <span className="inline-flex items-center gap-1 font-medium text-slate-700 dark:text-slate-300">
                          {isSent ? (
                            <ArrowUpRight className="w-3 h-3 text-[#0F62FE] dark:text-[#4589FF]" />
                          ) : (
                            <ArrowDownLeft className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                          )}
                          {isSent ? 'Đã gửi' : 'Đã nhận'}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono">{formatDateTime(rec.createdAtMs)}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono">{formatBytes(rec.size)}</span>
                        {rec.isZip && rec.fileCount > 1 && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{rec.fileCount} file (thư mục ZIP)</span>
                          </>
                        )}
                        {rec.peerDeviceName && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="truncate max-w-[160px]">{rec.peerDeviceName}</span>
                          </>
                        )}
                        {rec.roomId && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono">Phòng {rec.roomId}</span>
                          </>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
