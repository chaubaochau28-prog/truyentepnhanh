import { useEffect, useRef, useState, type FormEvent } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import {
  Camera,
  Check,
  Clock,
  Copy,
  Laptop,
  Link2,
  Loader2,
  Pencil,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react';
import type { DeviceIdentity, PairedDevice, PairingPinSession } from '../types/transfer';
import { formatDateTime } from '../utils/format';

interface PairedDevicesPanelProps {
  identity: DeviceIdentity;
  pairedDevices: PairedDevice[];
  onlinePeerIds: string[];
  connectingPeerIds: string[];
  activePeerId: string | null;
  pairingSession: PairingPinSession | null;
  onUpdateDeviceName: (name: string) => void;
  onStartPairing: () => void;
  onCancelPairing: () => void;
  onOpenScanner: () => void;
  onSelectPeer: (peerId: string) => void;
  onReconnectPeer: (peerId: string) => void;
  onRemovePeer: (peerId: string) => void;
  onCopySuccess: (label: string) => void;
}

function formatCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function PairedDevicesPanel({
  identity,
  pairedDevices,
  onlinePeerIds,
  connectingPeerIds,
  activePeerId,
  pairingSession,
  onUpdateDeviceName,
  onStartPairing,
  onCancelPairing,
  onOpenScanner,
  onSelectPeer,
  onReconnectPeer,
  onRemovePeer,
  onCopySuccess,
}: PairedDevicesPanelProps) {
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(identity.deviceName);
  const [copiedId, setCopiedId] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const hasAutoShownQrRef = useRef(false);

  useEffect(() => {
    setNameDraft(identity.deviceName);
  }, [identity.deviceName]);

  // Show pairing QR automatically once on load when no device is currently connected
  // so everyday users immediately see a QR code ready to scan.
  useEffect(() => {
    if (hasAutoShownQrRef.current) return;
    hasAutoShownQrRef.current = true;
    const params = new URLSearchParams(window.location.search);
    const hasIncomingLink = params.has('pair') || params.has('room');
    if (onlinePeerIds.length === 0 && !pairingSession && !hasIncomingLink) {
      onStartPairing();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!pairingSession) return;
    setNowMs(Date.now());
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [pairingSession]);

  const handleSaveName = (e: FormEvent) => {
    e.preventDefault();
    onUpdateDeviceName(nameDraft);
    setEditingName(false);
  };

  const copyText = async (text: string, kind: 'id' | 'link') => {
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
    if (kind === 'id') {
      setCopiedId(true);
      onCopySuccess('Đã sao chép ID thiết bị');
      setTimeout(() => setCopiedId(false), 1800);
    } else {
      setCopiedLink(true);
      onCopySuccess('Đã sao chép liên kết ghép đôi');
      setTimeout(() => setCopiedLink(false), 1800);
    }
  };

  const remainingMs = pairingSession ? Math.max(0, pairingSession.expiresAt - nowMs) : 0;

  return (
    <section
      aria-label="Thiết bị đã ghép đôi"
      className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 sm:p-6 flex flex-col gap-4"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-[#0F62FE] dark:text-[#4589FF] shrink-0" />
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 truncate">
              Thiết bị của tôi
            </h2>
          </div>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
            Quét mã QR 1 lần để ghép đôi — những lần sau mở web sẽ tự kết nối lại.
          </p>
        </div>
      </div>

      {/* Fixed Local Identity */}
      <div className="rounded-xl bg-slate-50 dark:bg-[#0B0E14] border border-slate-200/80 dark:border-slate-800 p-3 flex flex-col gap-2">
        {editingName ? (
          <form onSubmit={handleSaveName} className="flex items-center gap-1.5">
            <input
              type="text"
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              maxLength={40}
              autoFocus
              placeholder="Tên thiết bị..."
              className="flex-1 min-w-0 min-h-[34px] px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#121721] text-xs text-slate-900 dark:text-slate-100"
            />
            <button
              type="submit"
              aria-label="Lưu tên thiết bị"
              className="min-h-[34px] min-w-[34px] inline-flex items-center justify-center rounded-lg bg-[#0F62FE] dark:bg-[#4589FF] text-white cursor-pointer shrink-0"
            >
              <Check className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                setNameDraft(identity.deviceName);
                setEditingName(false);
              }}
              aria-label="Hủy"
              className="min-h-[34px] min-w-[34px] inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 cursor-pointer shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </form>
        ) : (
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              {identity.deviceType === 'mobile' ? (
                <Smartphone className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
              ) : (
                <Laptop className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
              )}
              <span className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                {identity.deviceName}
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                setNameDraft(identity.deviceName);
                setEditingName(true);
              }}
              className="inline-flex items-center gap-1 text-xs text-[#0F62FE] dark:text-[#60A5FA] hover:underline whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Pencil className="w-3 h-3" />
              Đổi tên
            </button>
          </div>
        )}

        <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
          <span className="font-mono truncate select-all" title={identity.deviceId}>
            {identity.deviceId}
          </span>
          <button
            type="button"
            onClick={() => void copyText(identity.deviceId, 'id')}
            className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-300 hover:text-[#0F62FE] dark:hover:text-[#60A5FA] whitespace-nowrap shrink-0 cursor-pointer"
          >
            {copiedId ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
            {copiedId ? 'Đã chép' : 'Chép ID'}
          </button>
        </div>
      </div>

      {/* Primary QR Pairing / Scan Actions */}
      <div className="flex flex-col gap-2">
        <button
          type="button"
          onClick={pairingSession ? onCancelPairing : onStartPairing}
          className="w-full min-h-[42px] px-4 inline-flex items-center justify-center gap-2 rounded-lg bg-[#0F62FE] dark:bg-[#4589FF] hover:bg-[#0353E9] dark:hover:bg-[#5E9CFF] text-white text-sm font-medium transition-colors cursor-pointer"
        >
          {pairingSession ? <X className="w-4 h-4 shrink-0" /> : <QrCode className="w-4 h-4 shrink-0" />}
          <span>{pairingSession ? 'Ẩn mã QR kết nối' : 'Tạo mã QR để kết nối'}</span>
        </button>
        <button
          type="button"
          onClick={onOpenScanner}
          className="w-full min-h-[40px] px-4 inline-flex items-center justify-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-100 text-sm font-medium transition-colors cursor-pointer"
        >
          <Camera className="w-4 h-4 shrink-0" />
          <span>Quét mã QR bằng máy ảnh</span>
        </button>
      </div>

      {/* Active One-Time QR + 6-digit PIN Pairing Panel (2-minute TTL) */}
      {pairingSession && (
        <div className="rounded-2xl border border-[#0F62FE]/30 dark:border-[#4589FF]/40 bg-[#0F62FE]/[0.03] dark:bg-[#4589FF]/[0.06] p-4 flex flex-col items-center gap-3">
          <div className="w-full flex items-center justify-between gap-2 text-xs">
            <span className="font-medium text-slate-700 dark:text-slate-200">
              Dùng điện thoại quét mã QR này
            </span>
            <span className="inline-flex items-center gap-1 font-mono font-semibold text-amber-600 dark:text-amber-400 tabular-nums shrink-0">
              <Clock className="w-3.5 h-3.5" />
              {formatCountdown(remainingMs)}
            </span>
          </div>

          <div className="p-2 rounded-2xl bg-white border border-slate-200 shadow-xs">
            <QRCodeSVG
              value={pairingSession.qrUrl}
              size={188}
              level="L"
              includeMargin={true}
              fgColor="#000000"
              bgColor="#FFFFFF"
            />
          </div>

          <div className="text-center">
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              Mã PIN xác thực một lần
            </div>
            <div className="font-mono text-2xl font-bold tracking-[0.26em] text-slate-900 dark:text-slate-100 tabular-nums">
              {pairingSession.pin}
            </div>
          </div>

          <div className="w-full grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => void copyText(pairingSession.qrUrl, 'link')}
              className="min-h-[36px] px-2.5 inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#121721] text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              {copiedLink ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Link2 className="w-3.5 h-3.5" />}
              {copiedLink ? 'Đã chép' : 'Chép link'}
            </button>
            <button
              type="button"
              onClick={onStartPairing}
              className="min-h-[36px] px-2.5 inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#121721] text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Mã QR mới
            </button>
          </div>
        </div>
      )}

      {/* Saved Paired Devices List */}
      <div className="border-t border-slate-200/80 dark:border-slate-800 pt-3.5">
        <div className="flex items-center justify-between mb-2">
          <span className="text-xs font-medium text-slate-600 dark:text-slate-400">
            Đã ghép đôi ({pairedDevices.length})
          </span>
        </div>

        {pairedDevices.length === 0 ? (
          <div className="rounded-xl bg-slate-50 dark:bg-[#0B0E14] border border-dashed border-slate-200 dark:border-slate-800 px-3.5 py-4 text-center text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
            Chưa có thiết bị nào được lưu. Quét mã QR phía trên hoặc bấm{' '}
            <strong className="font-medium text-slate-700 dark:text-slate-300">
              Tạo mã QR để kết nối
            </strong>
            .
          </div>
        ) : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800/80">
            {pairedDevices.map((device) => {
              const isOnline = onlinePeerIds.includes(device.peerId);
              const isConnecting = !isOnline && connectingPeerIds.includes(device.peerId);
              const isSelected = activePeerId === device.peerId && isOnline;

              return (
                <li
                  key={device.peerId}
                  className="py-2.5 first:pt-0 last:pb-0 flex items-center justify-between gap-2.5"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="relative w-9 h-9 rounded-xl bg-slate-100 dark:bg-slate-800/80 text-slate-700 dark:text-slate-200 flex items-center justify-center shrink-0">
                      {device.deviceType === 'mobile' ? (
                        <Smartphone className="w-4 h-4" />
                      ) : (
                        <Laptop className="w-4 h-4" />
                      )}
                      <span
                        className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-white dark:border-[#121721] ${
                          isOnline
                            ? 'bg-emerald-500'
                            : isConnecting
                              ? 'bg-[#0F62FE] animate-pulse'
                              : 'bg-slate-400'
                        }`}
                        title={isOnline ? 'Online' : isConnecting ? 'Đang kết nối' : 'Offline'}
                      />
                    </div>
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                        {device.name}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                        {isOnline
                          ? isSelected
                            ? `Online · Đang chọn gửi${device.source === 'lan' ? ' · Wi-Fi/LAN' : device.source === 'qr' ? ' · QR' : ''}`
                            : `Online${device.source === 'lan' ? ' · Wi-Fi/LAN' : device.source === 'qr' ? ' · QR' : ''}`
                          : isConnecting
                            ? 'Đang tự kết nối lại...'
                            : `Offline · ${formatDateTime(device.lastConnected)}${device.source === 'lan' ? ' · Wi-Fi/LAN' : device.source === 'qr' ? ' · QR' : ''}`}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {isOnline ? (
                      <button
                        type="button"
                        onClick={() => onSelectPeer(device.peerId)}
                        disabled={isSelected}
                        className={`min-h-[32px] px-2.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                          isSelected
                            ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-900 cursor-default'
                            : 'bg-[#0F62FE] dark:bg-[#4589FF] hover:bg-[#0353E9] text-white'
                        }`}
                      >
                        {isSelected ? 'Đang nối' : 'Chọn'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onReconnectPeer(device.peerId)}
                        title="Thử kết nối lại ngay"
                        aria-label={`Kết nối lại ${device.name}`}
                        className="min-h-[32px] min-w-[32px] inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        {isConnecting ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0F62FE]" />
                        ) : (
                          <RefreshCw className="w-3.5 h-3.5" />
                        )}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => onRemovePeer(device.peerId)}
                      title="Hủy ghép đôi"
                      aria-label={`Hủy ghép đôi ${device.name}`}
                      className="min-h-[32px] min-w-[32px] inline-flex items-center justify-center rounded-lg text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
