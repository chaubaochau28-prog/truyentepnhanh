import { useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from 'react';
import {
  Check,
  FileUp,
  FolderUp,
  Laptop,
  Loader2,
  MoreVertical,
  Pencil,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { PairedDevice, StagedBatch } from '../types/transfer';
import { formatDateTime, isIosDevice, isIosDeviceName } from '../utils/format';
import { scanDataTransfer, scanFileList } from '../utils/fileScanner';

interface PairedDevicesBarProps {
  pairedDevices: PairedDevice[];
  onlinePeerIds: string[];
  connectingPeerIds: string[];
  activePeerId: string | null;
  onSelectPeer: (peerId: string) => void;
  onRenamePeer: (peerId: string, nextName: string) => void;
  onToggleAutoAccept: (peerId: string) => void;
  onRemovePeer: (peerId: string) => void;
  onReconnectPeer: (peerId: string) => void;
  onSendBatchToPeer: (peerId: string, batch: StagedBatch) => void;
  onOfflineAttempt: (device: PairedDevice) => void;
}

export function PairedDevicesBar({
  pairedDevices,
  onlinePeerIds,
  connectingPeerIds,
  activePeerId,
  onSelectPeer,
  onRenamePeer,
  onToggleAutoAccept,
  onRemovePeer,
  onReconnectPeer,
  onSendBatchToPeer,
  onOfflineAttempt,
}: PairedDevicesBarProps) {
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState('');
  const [quickSendPeerId, setQuickSendPeerId] = useState<string | null>(null);
  const [dragOverPeerId, setDragOverPeerId] = useState<string | null>(null);
  const [pickerTargetId, setPickerTargetId] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  // Close menus on outside click or Escape
  useEffect(() => {
    const handlePointerDown = (e: MouseEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) {
        setOpenMenuId(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenuId(null);
        setEditingId(null);
        setQuickSendPeerId(null);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  // Sort Online devices first, then Connecting, then Offline (most recent first)
  const sortedDevices = useMemo(() => {
    const onlineSet = new Set(onlinePeerIds);
    const connectingSet = new Set(connectingPeerIds);
    return [...pairedDevices].sort((a, b) => {
      const rank = (d: PairedDevice) =>
        onlineSet.has(d.peerId) ? 0 : connectingSet.has(d.peerId) ? 1 : 2;
      const diff = rank(a) - rank(b);
      if (diff !== 0) return diff;
      return b.lastConnected - a.lastConnected;
    });
  }, [connectingPeerIds, onlinePeerIds, pairedDevices]);

  if (pairedDevices.length === 0) {
    return null;
  }

  const onlineCount = onlinePeerIds.length;
  const defaultPasteTargetId =
    activePeerId && onlinePeerIds.includes(activePeerId)
      ? activePeerId
      : onlinePeerIds.length === 1
        ? onlinePeerIds[0]
        : null;

  const startRename = (device: PairedDevice) => {
    setOpenMenuId(null);
    setQuickSendPeerId(null);
    setEditingId(device.peerId);
    setNameDraft(device.name);
  };

  const commitRename = (e: FormEvent, peerId: string) => {
    e.preventDefault();
    const cleaned = nameDraft.trim();
    if (cleaned) {
      onRenamePeer(peerId, cleaned);
    }
    setEditingId(null);
  };

  const openFilePicker = (peerId: string) => {
    setPickerTargetId(peerId);
    setOpenMenuId(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
      fileInputRef.current.click();
    }
  };

  const openFolderPicker = (peerId: string) => {
    setPickerTargetId(peerId);
    setOpenMenuId(null);
    if (folderInputRef.current) {
      folderInputRef.current.value = '';
      folderInputRef.current.click();
    }
  };

  const handleCardDragOver = (e: DragEvent<HTMLDivElement>, peerId: string) => {
    e.preventDefault();
    e.stopPropagation();
    if (dragOverPeerId !== peerId) {
      setDragOverPeerId(peerId);
    }
  };

  const handleCardDragLeave = (e: DragEvent<HTMLDivElement>, peerId: string) => {
    e.stopPropagation();
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      if (dragOverPeerId === peerId) setDragOverPeerId(null);
    }
  };

  const handleCardDrop = async (e: DragEvent<HTMLDivElement>, device: PairedDevice, isOnline: boolean) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOverPeerId(null);

    if (!isOnline) {
      onOfflineAttempt(device);
      return;
    }

    const batch = await scanDataTransfer(e.dataTransfer);
    if (batch.files.length === 0) return;
    setQuickSendPeerId(null);
    onSelectPeer(device.peerId);
    onSendBatchToPeer(device.peerId, batch);
  };

  const handleCardClick = (device: PairedDevice, isOnline: boolean) => {
    if (editingId === device.peerId || openMenuId === device.peerId) return;
    if (!isOnline) {
      onOfflineAttempt(device);
      return;
    }
    onSelectPeer(device.peerId);
    setQuickSendPeerId((prev) => (prev === device.peerId ? null : device.peerId));
  };

  return (
    <section
      ref={containerRef}
      aria-label="Thiết bị đã ghép đôi"
      className="mb-6"
    >
      {/* Hidden targeted pickers for click-to-send directly to a paired device */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          const targetId = pickerTargetId;
          const batch = scanFileList(e.target.files, false);
          if (targetId && batch.files.length > 0) {
            onSelectPeer(targetId);
            onSendBatchToPeer(targetId, batch);
            setQuickSendPeerId(null);
          }
          setPickerTargetId(null);
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
        className="hidden"
        onChange={(e) => {
          const targetId = pickerTargetId;
          const batch = scanFileList(e.target.files, true);
          if (targetId && batch.files.length > 0) {
            onSelectPeer(targetId);
            onSendBatchToPeer(targetId, batch);
            setQuickSendPeerId(null);
          }
          setPickerTargetId(null);
        }}
      />

      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2">
          <h2 className="text-sm sm:text-base font-semibold text-slate-900 dark:text-slate-100">
            Thiết bị đã ghép đôi
          </h2>
          <span className="text-xs font-mono text-slate-500 dark:text-slate-400 tabular-nums">
            ({onlineCount}/{pairedDevices.length} sẵn sàng)
          </span>
        </div>

        {defaultPasteTargetId && (
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Kéo thả file vào thẻ để gửi ngay · hoặc nhấn{' '}
            <kbd className="px-1.5 py-0.5 rounded bg-slate-200/70 dark:bg-slate-800 font-mono text-[11px] text-slate-700 dark:text-slate-300">
              Ctrl + V
            </kbd>{' '}
            để dán gửi nhanh
          </p>
        )}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        {sortedDevices.map((device) => {
          const isOnline = onlinePeerIds.includes(device.peerId);
          const isConnecting = !isOnline && connectingPeerIds.includes(device.peerId);
          const isManualIos =
            isIosDevice() || device.isIos === true || isIosDeviceName(device.name);
          const isActive = isOnline && defaultPasteTargetId === device.peerId;
          const isMenuOpen = openMenuId === device.peerId;
          const isEditing = editingId === device.peerId;
          const isDragOver = dragOverPeerId === device.peerId;
          const showQuickActions = isOnline && quickSendPeerId === device.peerId && !isEditing;

          return (
            <div
              key={device.peerId}
              role="button"
              tabIndex={0}
              onClick={() => handleCardClick(device, isOnline)}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handleCardClick(device, isOnline);
                }
              }}
              onDragOver={(e) => handleCardDragOver(e, device.peerId)}
              onDragLeave={(e) => handleCardDragLeave(e, device.peerId)}
              onDrop={(e) => void handleCardDrop(e, device, isOnline)}
              className={`relative rounded-2xl border p-4 transition-all select-none flex flex-col gap-3 text-left ${
                isDragOver
                  ? isOnline
                    ? 'border-[#0F62FE] dark:border-[#4589FF] bg-[#0F62FE]/8 dark:bg-[#4589FF]/15 ring-2 ring-[#0F62FE]/25'
                    : 'border-amber-400 dark:border-amber-600 bg-amber-50/70 dark:bg-amber-950/30'
                  : isActive
                    ? 'bg-white dark:bg-[#121721] border-emerald-300 dark:border-emerald-800/80 shadow-xs'
                    : isOnline
                      ? 'bg-white dark:bg-[#121721] border-slate-200 dark:border-slate-800 hover:border-[#0F62FE]/50 dark:hover:border-[#4589FF]/60'
                      : 'bg-slate-50/80 dark:bg-[#0F131B] border-slate-200/80 dark:border-slate-800/80 opacity-85 hover:opacity-100'
              } ${isEditing ? 'cursor-default' : 'cursor-pointer'}`}
            >
              {/* Drag-over direct drop overlay */}
              {isDragOver && (
                <div className="pointer-events-none absolute inset-0 rounded-2xl flex items-center justify-center bg-white/90 dark:bg-[#0B0E14]/90 z-10 border-2 border-dashed border-[#0F62FE] dark:border-[#4589FF]">
                  <span className="inline-flex items-center gap-2 text-xs sm:text-sm font-semibold text-[#0F62FE] dark:text-[#60A5FA] px-3 text-center">
                    <Upload className="w-4 h-4 shrink-0" />
                    {isOnline ? `Thả để gửi ngay tới ${device.name}` : 'Thiết bị đang ngoại tuyến'}
                  </span>
                </div>
              )}

              {/* Card Header: Icon + Name + Status + 3-dot Menu */}
              <div className="flex items-start justify-between gap-2.5">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <div
                    className={`relative w-11 h-11 rounded-xl flex items-center justify-center shrink-0 ${
                      isOnline
                        ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300'
                        : 'bg-slate-200/70 dark:bg-slate-800 text-slate-500 dark:text-slate-400'
                    }`}
                  >
                    {device.deviceType === 'mobile' ? (
                      <Smartphone className="w-5 h-5" />
                    ) : (
                      <Laptop className="w-5 h-5" />
                    )}
                    <span
                      aria-label={
                        isOnline
                          ? 'Đang sẵn sàng'
                          : isConnecting
                            ? 'Đang kết nối lại'
                            : isManualIos
                              ? 'Kết nối thủ công'
                              : 'Ngoại tuyến'
                      }
                      className={`absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full border-2 border-white dark:border-[#121721] ${
                        isOnline
                          ? 'bg-emerald-500'
                          : isConnecting
                            ? 'bg-[#0F62FE] animate-pulse'
                            : isManualIos
                              ? 'bg-amber-400'
                              : 'bg-slate-400'
                      }`}
                    />
                  </div>

                  <div className="min-w-0 flex-1">
                    {isEditing ? (
                      <form
                        onSubmit={(e) => commitRename(e, device.peerId)}
                        onClick={(e) => e.stopPropagation()}
                        className="flex items-center gap-1"
                      >
                        <input
                          type="text"
                          value={nameDraft}
                          onChange={(e) => setNameDraft(e.target.value)}
                          maxLength={40}
                          autoFocus
                          className="flex-1 min-w-0 min-h-[30px] px-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B0E14] text-xs font-medium text-slate-900 dark:text-slate-100"
                        />
                        <button
                          type="submit"
                          aria-label="Lưu tên thiết bị"
                          className="min-h-[30px] min-w-[30px] inline-flex items-center justify-center rounded-lg bg-[#0F62FE] text-white cursor-pointer shrink-0"
                        >
                          <Check className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingId(null)}
                          aria-label="Hủy đổi tên"
                          className="min-h-[30px] min-w-[30px] inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 cursor-pointer shrink-0"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </form>
                    ) : (
                      <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {device.name}
                      </div>
                    )}

                    <div className="text-xs text-slate-500 dark:text-slate-400 truncate mt-0.5">
                      {isOnline
                        ? isManualIos
                          ? isActive
                            ? 'Đang nối · Không lưu khi ngắt'
                            : 'Đang nối · Phiên tạm (iOS)'
                          : isActive
                            ? 'Đang sẵn sàng · Mặc định'
                            : 'Đang sẵn sàng'
                        : isConnecting
                          ? isManualIos
                            ? 'Đang kết nối...'
                            : 'Đang tự kết nối lại...'
                          : isManualIos
                            ? 'iOS · Kết nối thủ công'
                            : `Ngoại tuyến · ${formatDateTime(device.lastConnected)}`}
                    </div>
                  </div>
                </div>

                {/* 3-dot Options Menu */}
                <div className="relative shrink-0" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    aria-label={`Tùy chọn cho ${device.name}`}
                    aria-expanded={isMenuOpen}
                    onClick={() => setOpenMenuId((prev) => (prev === device.peerId ? null : device.peerId))}
                    className="min-h-[34px] min-w-[34px] inline-flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                  >
                    <MoreVertical className="w-4 h-4" />
                  </button>

                  {isMenuOpen && (
                    <div
                      role="menu"
                      className="absolute right-0 top-9 z-30 w-56 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#171D29] shadow-lg p-1.5 flex flex-col gap-0.5"
                    >
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => startRename(device)}
                        className="w-full min-h-[38px] px-3 rounded-lg flex items-center gap-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 text-left cursor-pointer"
                      >
                        <Pencil className="w-3.5 h-3.5 shrink-0" />
                        Đổi tên thiết bị
                      </button>

                      <button
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={device.autoAccept}
                        onClick={() => {
                          onToggleAutoAccept(device.peerId);
                          setOpenMenuId(null);
                        }}
                        className="w-full min-h-[38px] px-3 rounded-lg flex items-center justify-between gap-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 text-left cursor-pointer"
                      >
                        <span className="flex items-center gap-2.5">
                          <ShieldCheck className="w-3.5 h-3.5 shrink-0 text-[#0F62FE] dark:text-[#4589FF]" />
                          Tự động nhận file
                        </span>
                        <span
                          className={`inline-flex h-4 w-7 items-center rounded-full transition-colors shrink-0 ${
                            device.autoAccept ? 'bg-emerald-500' : 'bg-slate-300 dark:bg-slate-700'
                          }`}
                        >
                          <span
                            className={`h-3 w-3 rounded-full bg-white shadow transition-transform ${
                              device.autoAccept ? 'translate-x-3.5' : 'translate-x-0.5'
                            }`}
                          />
                        </span>
                      </button>

                      {!isOnline && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onReconnectPeer(device.peerId);
                            setOpenMenuId(null);
                          }}
                          className="w-full min-h-[38px] px-3 rounded-lg flex items-center gap-2.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 text-left cursor-pointer"
                        >
                          {isConnecting ? (
                            <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin text-[#0F62FE]" />
                          ) : (
                            <RefreshCw className="w-3.5 h-3.5 shrink-0" />
                          )}
                          Thử kết nối lại ngay
                        </button>
                      )}

                      <div className="my-1 border-t border-slate-100 dark:border-slate-800" />

                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setOpenMenuId(null);
                          onRemovePeer(device.peerId);
                        }}
                        className="w-full min-h-[38px] px-3 rounded-lg flex items-center gap-2.5 text-xs font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 text-left cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5 shrink-0" />
                        Hủy ghép đôi
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {/* Quick Send File / Folder Row when tapped/clicked */}
              {showQuickActions ? (
                <div
                  className="grid grid-cols-2 gap-2 pt-2 border-t border-slate-100 dark:border-slate-800"
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    onClick={() => openFilePicker(device.peerId)}
                    className="min-h-[38px] px-3 inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#0F62FE] dark:bg-[#4589FF] hover:bg-[#0353E9] text-white text-xs font-medium transition-colors cursor-pointer"
                  >
                    <FileUp className="w-3.5 h-3.5 shrink-0" />
                    Gửi File
                  </button>
                  <button
                    type="button"
                    onClick={() => openFolderPicker(device.peerId)}
                    className="min-h-[38px] px-3 inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 text-xs font-medium transition-colors cursor-pointer"
                  >
                    <FolderUp className="w-3.5 h-3.5 shrink-0" />
                    Gửi Thư mục
                  </button>
                </div>
              ) : !isOnline && isManualIos ? (
                <div
                  className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100/80 dark:border-slate-800/70"
                  onClick={(e) => e.stopPropagation()}
                >
                  <span className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug">
                    Kết nối qua QR / Wi-Fi / LAN hoặc bấm nối
                  </span>
                  <button
                    type="button"
                    onClick={() => onReconnectPeer(device.peerId)}
                    className="min-h-[30px] px-2.5 inline-flex items-center gap-1 rounded-lg bg-[#0F62FE] dark:bg-[#4589FF] hover:bg-[#0353E9] text-white text-[11px] font-medium whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {isConnecting ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <RefreshCw className="w-3 h-3" />
                    )}
                    Kết nối lại
                  </button>
                </div>
              ) : (
                <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 pt-1 border-t border-slate-100/80 dark:border-slate-800/70">
                  <span>
                    {isOnline
                      ? 'Chạm để gửi hoặc kéo thả file vào đây'
                      : 'Chạm để kiểm tra kết nối'}
                  </span>
                  <span className="shrink-0 ml-2">
                    {device.autoAccept ? 'Tự nhận' : 'Hỏi trước'}
                  </span>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
