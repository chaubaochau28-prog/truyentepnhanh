import { useState, type FormEvent } from 'react';
import { QRCodeSVG } from 'qrcode.react';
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

  const handleJoinSubmit = (e: FormEvent) => {
    e.preventDefault();
    const cleaned = normalizeRoomId(manualCode);
    if (!cleaned) return;
    onConnectRoom(cleaned);
    setManualCode('');
  };

  const isConnected = connectionState === 'connected';
  const isConnecting = connectionState === 'connecting' || connectionState === 'initializing';

  return (
    <section
      aria-label="Kết nối thiết bị"
      className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 sm:p-6 flex flex-col gap-5"
    >
      {/* Connection State Header */}
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            Kết nối thiết bị
          </h2>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            {isConnected
              ? `Đang ghép nối với ${remoteDeviceName || 'thiết bị kia'}`
              : 'Quét mã QR hoặc nhập mã phòng để bắt đầu truyền trực tiếp.'}
          </p>
        </div>

        <button
          type="button"
          onClick={onRegenerateRoom}
          title="Tạo mã phòng mới"
          aria-label="Tạo mã phòng mới"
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
              <div className="text-xs text-emerald-700 dark:text-emerald-400 flex items-center gap-1.5 mt-0.5">
                <Smartphone className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{remoteDeviceName || 'Thiết bị đối tác'}</span>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">Phòng {roomId}</span>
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
          {/* QR Code Surface (always crisp white for reliable phone camera scan) */}
          <div className="flex flex-col items-center gap-4 py-1">
            <div className="p-2.5 rounded-2xl bg-white border border-slate-200 shadow-xs flex items-center justify-center min-h-[212px] min-w-[212px]">
              {shareUrl && isHostMode ? (
                <QRCodeSVG
                  value={shareUrl}
                  size={192}
                  level="L"
                  includeMargin={true}
                  fgColor="#000000"
                  bgColor="#FFFFFF"
                />
              ) : (
                <div className="flex flex-col items-center gap-2 text-slate-500 text-sm">
                  {isConnecting ? (
                    <>
                      <Loader2 className="w-6 h-6 animate-spin text-[#0F62FE]" />
                      <span>{connectionState === 'initializing' ? 'Đang tạo phòng...' : 'Đang bắt tay...'}</span>
                    </>
                  ) : (
                    <>
                      <AlertCircle className="w-6 h-6 text-rose-500" />
                      <span className="text-center max-w-[160px]">
                        {isHostMode ? 'Chưa thể tạo mã QR' : `Phòng ${roomId}`}
                      </span>
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Room ID + Quick Copy */}
            <div className="w-full flex flex-col items-center gap-2">
              <div className="text-xs text-slate-500 dark:text-slate-400">
                Mã phòng hiện tại
              </div>
              <div className="font-mono tabular-nums text-2xl font-semibold tracking-[0.18em] text-slate-900 dark:text-slate-100 select-all">
                {roomId || '------'}
              </div>

              <div className="w-full grid grid-cols-2 gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => handleCopy(roomId, 'id')}
                  disabled={!roomId}
                  className="min-h-[42px] px-3 inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap cursor-pointer"
                >
                  {copiedId ? <Check className="w-4 h-4 text-emerald-600" /> : <Copy className="w-4 h-4" />}
                  {copiedId ? 'Đã chép' : 'Chép mã'}
                </button>
                <button
                  type="button"
                  onClick={() => handleCopy(shareUrl, 'link')}
                  disabled={!shareUrl}
                  className="min-h-[42px] px-3 inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap cursor-pointer"
                >
                  {copiedLink ? <Check className="w-4 h-4 text-emerald-600" /> : <Link2 className="w-4 h-4" />}
                  {copiedLink ? 'Đã chép' : 'Chép link'}
                </button>
              </div>

              <button
                type="button"
                onClick={onOpenScanner}
                className="w-full min-h-[42px] px-4 inline-flex items-center justify-center gap-2 rounded-lg bg-[#0F62FE] dark:bg-[#4589FF] hover:bg-[#0353E9] dark:hover:bg-[#5E9CFF] text-white text-sm font-medium transition-colors whitespace-nowrap cursor-pointer"
              >
                <Camera className="w-4 h-4 shrink-0" />
                Quét mã QR bằng máy ảnh
              </button>
            </div>
          </div>

          {/* Inline Error Message */}
          {errorMessage && (
            <div className="rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/60 px-3 py-2.5 text-xs text-rose-700 dark:text-rose-300 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="flex-1">{errorMessage}</div>
            </div>
          )}

          {/* Status line (mobile visible too) */}
          <div className="text-center text-xs text-slate-500 dark:text-slate-400">
            {connectionState === 'waiting' && 'Đang chờ thiết bị kia quét mã QR hoặc nhập mã...'}
            {connectionState === 'connecting' && `Đang kết nối tới phòng ${roomId}...`}
            {connectionState === 'disconnected' && 'Phiên kết nối đã kết thúc. Bạn có thể kết nối lại.'}
            {connectionState === 'initializing' && 'Đang mở kết nối WebRTC trên trình duyệt...'}
          </div>

          {/* Manual Join Form */}
          <div className="border-t border-slate-200/80 dark:border-slate-800 pt-4">
            <label
              htmlFor="manual-room-input"
              className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-2"
            >
              Hoặc nhập mã phòng thiết bị kia
            </label>
            <form onSubmit={handleJoinSubmit} className="flex items-center gap-2">
              <input
                id="manual-room-input"
                type="text"
                value={manualCode}
                onChange={(e) => setManualCode(normalizeRoomId(e.target.value))}
                placeholder="VD: AB12CD"
                maxLength={12}
                autoComplete="off"
                spellCheck={false}
                className="flex-1 min-w-0 min-h-[42px] px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B0E14] font-mono text-sm uppercase tracking-wider text-slate-900 dark:text-slate-100 placeholder:text-slate-400 placeholder:normal-case placeholder:tracking-normal"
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
