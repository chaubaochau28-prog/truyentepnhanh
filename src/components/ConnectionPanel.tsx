import { useState, type FormEvent } from 'react';
import {
  AlertCircle,
  Camera,
  Check,
  Copy,
  Link2,
  Loader2,
  RefreshCw,
  Smartphone,
  Unplug,
  Wifi,
} from 'lucide-react';
import type { ConnectionState } from '../types/transfer';
import { normalizeRoomId } from '../utils/format';

interface ConnectionPanelProps {
  roomId: string;
  shareUrl: string;
  isHostMode: boolean;
  connectionState: ConnectionState;
  remoteDeviceName: string | null;
  errorMessage: string | null;
  autoDownload: boolean;
  onToggleAutoDownload: () => void;
  onConnectRoom: (targetRoomId: string) => void;
  onRegenerateRoom: () => void;
  onDisconnect: () => void;
  onOpenScanner: () => void;
  onCopySuccess: (label: string) => void;
}

export function ConnectionPanel({
  roomId,
  shareUrl,
  isHostMode,
  connectionState,
  remoteDeviceName,
  errorMessage,
  autoDownload,
  onToggleAutoDownload,
  onConnectRoom,
  onRegenerateRoom,
  onDisconnect,
  onOpenScanner,
  onCopySuccess,
}: ConnectionPanelProps) {
  const [manualCode, setManualCode] = useState('');
  const [copiedId, setCopiedId] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  const handleCopy = async (text: string, type: 'id' | 'link') => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    }

    if (type === 'id') {
      setCopiedId(true);
      onCopySuccess('Đã sao chép mã phòng');
      setTimeout(() => setCopiedId(false), 1800);
    } else {
      setCopiedLink(true);
      onCopySuccess('Đã sao chép liên kết kết nối');
      setTimeout(() => setCopiedLink(false), 1800);
    }
  };

  const normalizeManualInput = (raw: string): string => {
    const trimmed = raw.trim();
    if (/^2cdrop-/i.test(trimmed)) {
      return trimmed.replace(/^2cdrop-/i, '2cdrop-').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
    }
    return normalizeRoomId(trimmed);
  };

  const handleJoinSubmit = (e: FormEvent) => {
    e.preventDefault();
    const cleaned = normalizeManualInput(manualCode);
    if (!cleaned || cleaned.length < 4) return;
    onConnectRoom(cleaned);
    setManualCode('');
  };

  const isConnected = connectionState === 'connected';
  const isConnecting = connectionState === 'connecting' || connectionState === 'initializing';
  const isLongId = roomId.startsWith('2cdrop-');

  return (
    <section
      aria-label="Kết nối nhanh"
      className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 sm:p-6 flex flex-col gap-5"
    >
      {/* Connection State Header */}
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            Trạng thái kết nối
          </h2>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            {isConnected
              ? `Đang kết nối trực tiếp với ${remoteDeviceName || 'thiết bị kia'}`
              : 'Dùng mục Thiết bị đã ghép đôi để quét QR hoặc nhập mã thiết bị bên dưới.'}
          </p>
        </div>

        <button
          type="button"
          onClick={onRegenerateRoom}
          title="Khởi động lại kết nối"
          aria-label="Khởi động lại kết nối"
          className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
        >
          <RefreshCw className={`w-4 h-4 ${connectionState === 'initializing' ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {/* Connected View */}
      {isConnected ? (
        <div className="rounded-xl bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200/80 dark:border-emerald-900/60 p-4 flex flex-col gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0">
              <Wifi className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-emerald-900 dark:text-emerald-200 truncate">
                Đã kết nối P2P trực tiếp
              </div>
              <div className="text-xs text-emerald-700 dark:text-emerald-400 flex items-center gap-1.5 mt-0.5 min-w-0">
                <Smartphone className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{remoteDeviceName || 'Thiết bị đối tác'}</span>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onDisconnect}
            className="w-full min-h-[42px] px-4 inline-flex items-center justify-center gap-2 rounded-lg border border-emerald-300/80 dark:border-emerald-800 bg-white dark:bg-[#0B0E14] text-sm font-medium text-slate-700 dark:text-slate-200 hover:text-rose-600 dark:hover:text-rose-400 hover:border-rose-300 dark:hover:border-rose-800 transition-colors cursor-pointer"
          >
            <Unplug className="w-4 h-4" />
            Ngắt kết nối
          </button>
        </div>
      ) : (
        <>
          {/* Compact status + copy ID/link row */}
          <div className="rounded-xl bg-slate-50 dark:bg-[#0B0E14] border border-slate-200/80 dark:border-slate-800 p-3.5 flex flex-col gap-3">
            <div className="flex items-center gap-2.5 text-xs text-slate-600 dark:text-slate-300">
              {isConnecting ? (
                <Loader2 className="w-4 h-4 animate-spin text-[#0F62FE] shrink-0" />
              ) : (
                <Wifi className="w-4 h-4 text-slate-400 shrink-0" />
              )}
              <span className="truncate">
                {connectionState === 'waiting' && 'Sẵn sàng nhận kết nối trực tiếp'}
                {connectionState === 'connecting' && `Đang kết nối tới ${roomId}...`}
                {connectionState === 'disconnected' && 'Phiên kết nối đã kết thúc.'}
                {connectionState === 'initializing' && 'Đang mở kết nối WebRTC...'}
              </span>
            </div>

            {!isHostMode && roomId && (
              <div
                className={`font-mono text-slate-900 dark:text-slate-100 select-all break-all ${
                  isLongId ? 'text-xs font-medium' : 'text-sm font-semibold tracking-wider'
                }`}
              >
                {roomId}
              </div>
            )}

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => handleCopy(roomId, 'id')}
                disabled={!roomId}
                className="min-h-[38px] px-3 inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#121721] text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap cursor-pointer"
              >
                {copiedId ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedId ? 'Đã chép' : 'Chép mã'}
              </button>
              <button
                type="button"
                onClick={() => handleCopy(shareUrl, 'link')}
                disabled={!shareUrl}
                className="min-h-[38px] px-3 inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#121721] text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap cursor-pointer"
              >
                {copiedLink ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Link2 className="w-3.5 h-3.5" />}
                {copiedLink ? 'Đã chép' : 'Chép link'}
              </button>
            </div>

            <button
              type="button"
              onClick={onOpenScanner}
              className="w-full min-h-[38px] px-4 inline-flex items-center justify-center gap-2 rounded-lg border border-[#0F62FE]/30 dark:border-[#4589FF]/40 text-[#0F62FE] dark:text-[#4589FF] hover:bg-[#0F62FE]/5 dark:hover:bg-[#4589FF]/10 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer"
            >
              <Camera className="w-3.5 h-3.5 shrink-0" />
              Quét mã QR bằng máy ảnh
            </button>
          </div>

          {/* Inline Error Message */}
          {errorMessage && (
            <div className="rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/60 px-3 py-2.5 text-xs text-rose-700 dark:text-rose-300 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="flex-1">{errorMessage}</div>
            </div>
          )}

          {/* Manual Join Form */}
          <div className="border-t border-slate-200/80 dark:border-slate-800 pt-4">
            <label
              htmlFor="manual-room-input"
              className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-2"
            >
              Hoặc nhập mã thiết bị / mã phòng
            </label>
            <form onSubmit={handleJoinSubmit} className="flex items-center gap-2">
              <input
                id="manual-room-input"
                type="text"
                value={manualCode}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val.trim().toLowerCase().startsWith('2cdrop') || val.includes('-')) {
                    setManualCode(val.replace(/\s+/g, '').slice(0, 32));
                  } else {
                    setManualCode(val.trim().slice(0, 32));
                  }
                }}
                placeholder="VD: 2cdrop-xxxx hoặc AB12CD"
                maxLength={32}
                autoComplete="off"
                spellCheck={false}
                className="flex-1 min-w-0 min-h-[42px] px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0E14] font-mono text-xs sm:text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400"
              />
              <button
                type="submit"
                disabled={manualCode.trim().length < 4}
                className="min-h-[42px] px-4 rounded-lg bg-[#0F62FE] dark:bg-[#4589FF] hover:bg-[#0353E9] dark:hover:bg-[#5E9CFF] disabled:opacity-45 text-white text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Kết nối
              </button>
            </form>
          </div>
        </>
      )}

      {/* Auto-download setting */}
      <div className="border-t border-slate-200/80 dark:border-slate-800 pt-4 flex items-center justify-between gap-3">
        <div>
          <div className="text-sm font-medium text-slate-800 dark:text-slate-200">
            Tự động tải về
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400">
            Lưu file ngay khi nhận đủ 100%
          </div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={autoDownload}
          onClick={onToggleAutoDownload}
          className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
            autoDownload ? 'bg-[#0F62FE] dark:bg-[#4589FF]' : 'bg-slate-200 dark:bg-slate-700'
          }`}
        >
          <span
            aria-hidden="true"
            className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
              autoDownload ? 'translate-x-5' : 'translate-x-0'
            }`}
          />
        </button>
      </div>
    </section>
  );
}
