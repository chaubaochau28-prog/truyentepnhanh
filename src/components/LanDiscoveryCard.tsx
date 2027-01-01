import { useState, type FormEvent } from 'react';
import { Check, Laptop, Loader2, Pencil, Radar, RefreshCw, Smartphone, Tablet, X } from 'lucide-react';
import type { DiscoveryStatus, DiscoveryTransport } from '../hooks/useLanDiscovery';
import type { DeviceType, LanPeer } from '../types/transfer';

interface LanDiscoveryCardProps {
  status: DiscoveryStatus;
  transport: DiscoveryTransport;
  peers: LanPeer[];
  networkCodes: string[];
  deviceName: string;
  activeRoomId: string;
  onlinePeerIds?: string[];
  isConnected: boolean;
  onChangeDeviceName: (name: string) => void;
  onRefresh: () => void;
  onSelectPeer: (peer: LanPeer) => void;
}

function DeviceGlyph({ type }: { type: DeviceType }) {
  if (type === 'mobile') return <Smartphone className="w-5 h-5" />;
  if (type === 'tablet') return <Tablet className="w-5 h-5" />;
  return <Laptop className="w-5 h-5" />;
}

export function LanDiscoveryCard({
  status,
  transport,
  peers,
  networkCodes,
  deviceName,
  activeRoomId,
  onlinePeerIds = [],
  isConnected,
  onChangeDeviceName,
  onRefresh,
  onSelectPeer,
}: LanDiscoveryCardProps) {
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(deviceName);

  const handleSaveName = (e: FormEvent) => {
    e.preventDefault();
    onChangeDeviceName(nameDraft);
    setEditingName(false);
  };

  return (
    <section
      aria-label="Thiết bị cùng mạng Wi-Fi/LAN"
      className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 sm:p-6 flex flex-col gap-4"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Radar
              className={`w-4 h-4 shrink-0 ${
                status === 'ready'
                  ? `text-[#0F62FE] dark:text-[#4589FF] ${peers.length === 0 ? 'animate-pulse' : ''}`
                  : 'text-slate-400'
              }`}
            />
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 truncate">
              Cùng mạng Wi-Fi / LAN
            </h2>
          </div>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {status === 'ready'
              ? peers.length > 0
                ? `Tìm thấy ${peers.length} thiết bị đang mở — chạm để kết nối ngay.`
                : transport === 'http'
                  ? 'Đang tự dò thiết bị (chế độ tương thích mạng)...'
                  : transport === 'p2p'
                    ? 'Đang tự động dò thiết bị cùng mạng Wi-Fi (chế độ P2P)...'
                    : 'Đang tự động dò tìm thiết bị khác cùng mạng Wi-Fi...'
              : status === 'connecting'
                ? 'Đang kết nối bộ dò tìm mạng nội bộ...'
                : 'Không thể kết nối bộ dò tìm tự động trên mạng này.'}
          </p>
        </div>

        <button
          type="button"
          onClick={onRefresh}
          title="Tìm lại thiết bị"
          aria-label="Tìm lại thiết bị"
          className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
        >
          <RefreshCw className={`w-4 h-4 ${status === 'connecting' ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {/* Editable local device label so identical devices are easy to tell apart */}
      {editingName ? (
        <form onSubmit={handleSaveName} className="flex items-center gap-1.5">
          <input
            type="text"
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            maxLength={40}
            autoFocus
            placeholder="Đặt tên thiết bị này..."
            className="flex-1 min-w-0 min-h-[36px] px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B0E14] text-xs text-slate-900 dark:text-slate-100"
          />
          <button
            type="submit"
            aria-label="Lưu tên thiết bị"
            className="min-h-[36px] min-w-[36px] inline-flex items-center justify-center rounded-lg bg-[#0F62FE] dark:bg-[#4589FF] text-white cursor-pointer shrink-0"
          >
            <Check className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => {
              setNameDraft(deviceName);
              setEditingName(false);
            }}
            aria-label="Hủy"
            className="min-h-[36px] min-w-[36px] inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </form>
      ) : (
        <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
          <span className="truncate">
            Hiển thị là: <strong className="font-medium text-slate-700 dark:text-slate-200">{deviceName}</strong>
          </span>
          <button
            type="button"
            onClick={() => {
              setNameDraft(deviceName);
              setEditingName(true);
            }}
            className="inline-flex items-center gap-1 text-[#0F62FE] dark:text-[#60A5FA] hover:underline whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Pencil className="w-3 h-3" />
            Đổi tên
          </button>
        </div>
      )}

      {networkCodes.length > 0 && (
        <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
          <span>
            Nhóm mạng Wi-Fi:{' '}
            <strong className="font-mono font-semibold text-slate-700 dark:text-slate-200 tracking-wide">
              {networkCodes.join(' / ')}
            </strong>
          </span>
          <span className="text-slate-400 dark:text-slate-500">
            {transport === 'ws+mqtt'
              ? 'WS + Nhanh'
              : transport === 'http+mqtt'
                ? 'HTTP + Nhanh'
                : transport === 'mqtt'
                  ? 'Nhanh'
                  : transport === 'ws+p2p'
                    ? 'WS + P2P'
                    : transport === 'http+p2p'
                      ? 'HTTP + P2P'
                      : transport === 'p2p'
                        ? 'P2P'
                        : transport === 'ws'
                          ? 'WS'
                          : transport === 'http'
                            ? 'HTTP'
                            : ''}
          </span>
        </div>
      )}

      {status === 'connecting' && peers.length === 0 ? (
        <div className="py-4 flex items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400">
          <Loader2 className="w-4 h-4 animate-spin text-[#0F62FE] dark:text-[#4589FF]" />
          <span>Đang quét mạng nội bộ...</span>
        </div>
      ) : status === 'unavailable' ? (
        <div className="rounded-xl bg-slate-50 dark:bg-[#0B0E14] border border-slate-200/70 dark:border-slate-800 px-3.5 py-3 text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
          Bạn vẫn có thể kết nối siêu tốc bằng cách <strong className="font-medium text-slate-700 dark:text-slate-300">quét mã QR</strong> hoặc <strong className="font-medium text-slate-700 dark:text-slate-300">nhập mã phòng</strong> ở khung trên.
        </div>
      ) : peers.length === 0 ? (
        <div className="rounded-xl bg-slate-50 dark:bg-[#0B0E14] border border-dashed border-slate-200 dark:border-slate-800 px-4 py-4 text-center text-xs text-slate-500 dark:text-slate-400 leading-relaxed space-y-1.5">
          <p>
            Mở ứng dụng này trên thiết bị khác dùng chung Wi-Fi để tự động hiện ra tại đây.
          </p>
          <p className="text-[11px] text-slate-400 dark:text-slate-500">
            Cả hai máy cần cùng <strong className="font-medium text-slate-600 dark:text-slate-300">Nhóm mạng Wi-Fi</strong> (tắt 4G, VPN / 1.1.1.1 / iCloud Private Relay).
          </p>
        </div>
      ) : (
        <ul className="divide-y divide-slate-100 dark:divide-slate-800/80">
          {peers.map((peer) => {
            const canonicalId = peer.deviceId || peer.roomId;
            const isCurrentPartner =
              onlinePeerIds.includes(canonicalId) ||
              (isConnected && peer.roomId === activeRoomId);
            return (
              <li
                key={canonicalId}
                className="py-3 first:pt-0 last:pb-0 flex items-center justify-between gap-3"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-xl bg-slate-100 dark:bg-slate-800/80 text-slate-700 dark:text-slate-200 flex items-center justify-center shrink-0">
                    <DeviceGlyph type={peer.deviceType} />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                      {peer.deviceName}
                    </div>
                    <div className="text-xs text-slate-500 dark:text-slate-400 font-mono truncate">
                      {canonicalId.startsWith('2cdrop-') ? canonicalId : `Phòng ${canonicalId}`}
                      {!peer.isAvailable && !isCurrentPartner ? ' · Đang bận' : ''}
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => onSelectPeer(peer)}
                  disabled={isCurrentPartner}
                  className={`min-h-[38px] px-3.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    isCurrentPartner
                      ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-900 cursor-default'
                      : 'bg-[#0F62FE] dark:bg-[#4589FF] hover:bg-[#0353E9] dark:hover:bg-[#5E9CFF] text-white'
                  }`}
                >
                  {isCurrentPartner ? 'Đã nối' : 'Kết nối'}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
