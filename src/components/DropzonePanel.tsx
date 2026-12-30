import { useRef, useState, type ChangeEvent, type DragEvent, type KeyboardEvent } from 'react';
import {
  FileArchive,
  FilePlus2,
  FolderUp,
  Loader2,
  MessageSquareText,
  Send,
  Upload,
  X,
} from 'lucide-react';
import type { StagedBatch, ZipProgressState } from '../types/transfer';
import { formatBytes } from '../utils/format';
import { scanDataTransfer, scanFileList } from '../utils/fileScanner';

interface DropzonePanelProps {
  isConnected: boolean;
  zipProgress: ZipProgressState;
  stagedBatch: StagedBatch | null;
  onStageBatch: (batch: StagedBatch) => void;
  onClearStaged: () => void;
  onSendStagedIndividual: () => void;
  onSendStagedAsZip: () => void;
  onDirectFilesDroppedOrPicked: (batch: StagedBatch) => void;
  onSendText: (text: string) => boolean;
}

export function DropzonePanel({
  isConnected,
  zipProgress,
  stagedBatch,
  onStageBatch,
  onClearStaged,
  onSendStagedIndividual,
  onSendStagedAsZip,
  onDirectFilesDroppedOrPicked,
  onSendText,
}: DropzonePanelProps) {
  const [isDragging, setIsDragging] = useState(false);
  const [isScanning, setIsScanning] = useState(false);
  const [showTextComposer, setShowTextComposer] = useState(false);
  const [textDraft, setTextDraft] = useState('');

  const dragCounterRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const textAreaRef = useRef<HTMLTextAreaElement>(null);

  const handleBatch = (batch: StagedBatch) => {
    if (batch.files.length === 0) return;

    // Folder drop or folder pick -> immediately pack ZIP & send
    if (batch.hasFolder) {
      onDirectFilesDroppedOrPicked(batch);
      return;
    }

    // Single file -> send directly with zero friction
    if (batch.files.length === 1) {
      onDirectFilesDroppedOrPicked(batch);
      return;
    }

    // Multiple loose files -> let user choose between "Gửi lẻ từng file" or "Gửi dạng ZIP"
    onStageBatch(batch);
  };

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current += 1;
    setIsDragging(true);
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) {
      setIsDragging(false);
    }
  };

  const handleDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current = 0;
    setIsDragging(false);

    if (zipProgress.active || isScanning) return;

    setIsScanning(true);
    try {
      const batch = await scanDataTransfer(e.dataTransfer);
      handleBatch(batch);
    } finally {
      setIsScanning(false);
    }
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const batch = scanFileList(e.target.files, false);
    e.target.value = '';
    handleBatch(batch);
  };

  const handleFolderChange = (e: ChangeEvent<HTMLInputElement>) => {
    const batch = scanFileList(e.target.files, true);
    e.target.value = '';
    handleBatch(batch);
  };

  const openTextComposer = () => {
    setShowTextComposer(true);
    setTimeout(() => {
      textAreaRef.current?.focus();
    }, 50);
  };

  const submitText = () => {
    const ok = onSendText(textDraft);
    if (ok) {
      setTextDraft('');
    }
  };

  const handleTextKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      submitText();
    }
  };

  // Attributes for folder picker without triggering TS errors
  const folderInputProps = {
    webkitdirectory: '',
    directory: '',
  } as Record<string, string>;

  return (
    <section
      aria-label="Khu vực gửi file và thư mục"
      className="bg-white dark:bg-[#121721] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 sm:p-6 flex flex-col gap-4"
    >
      {/* Hidden native inputs */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        onChange={handleFileChange}
        className="hidden"
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        onChange={handleFolderChange}
        className="hidden"
        {...folderInputProps}
      />

      {/* Dropzone Area */}
      <div
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`relative rounded-xl border-2 border-dashed transition-colors px-4 py-8 sm:py-10 flex flex-col items-center justify-center text-center gap-4 ${
          isDragging
            ? 'border-[#0F62FE] dark:border-[#4589FF] bg-[#0F62FE]/5 dark:bg-[#4589FF]/10'
            : 'border-slate-300 dark:border-slate-700 bg-slate-50/60 dark:bg-[#0B0E14]/50 hover:border-slate-400 dark:hover:border-slate-600'
        }`}
      >
        <div
          className={`w-12 h-12 rounded-2xl flex items-center justify-center transition-colors ${
            isDragging
              ? 'bg-[#0F62FE] text-white'
              : 'bg-white dark:bg-[#121721] border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200'
          }`}
        >
          {zipProgress.active || isScanning ? (
            <Loader2 className="w-6 h-6 animate-spin text-[#0F62FE] dark:text-[#4589FF]" />
          ) : (
            <Upload className="w-6 h-6" />
          )}
        </div>

        <div className="max-w-md">
          <h1 className="text-lg sm:text-xl font-semibold text-slate-900 dark:text-slate-100 text-balance">
            {isDragging
              ? 'Thả file hoặc thư mục vào đây'
              : 'Kéo thả file hoặc cả thư mục'}
          </h1>
          <p className="mt-1.5 text-sm text-slate-500 dark:text-slate-400">
            {isConnected
              ? 'Truyền trực tiếp qua mạng Wi-Fi/LAN, giữ nguyên chất lượng gốc. Thư mục được tự động đóng gói ZIP không nén siêu nhanh.'
              : 'Hãy kết nối thiết bị ở khung bên trái, sau đó thả file hoặc thư mục vào đây để gửi.'}
          </p>
        </div>

        {/* 3 Quick Action Buttons */}
        <div className="w-full max-w-lg grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
          <button
            type="button"
            disabled={zipProgress.active || isScanning}
            onClick={() => fileInputRef.current?.click()}
            className="min-h-[44px] px-4 inline-flex items-center justify-center gap-2 rounded-xl bg-[#0F62FE] dark:bg-[#4589FF] hover:bg-[#0353E9] dark:hover:bg-[#5E9CFF] disabled:opacity-50 text-white text-sm font-medium transition-colors whitespace-nowrap cursor-pointer"
          >
            <FilePlus2 className="w-4 h-4 shrink-0" />
            Chọn File
          </button>

          <button
            type="button"
            disabled={zipProgress.active || isScanning}
            onClick={() => folderInputRef.current?.click()}
            className="min-h-[44px] px-4 inline-flex items-center justify-center gap-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#121721] hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 text-slate-800 dark:text-slate-100 text-sm font-medium transition-colors whitespace-nowrap cursor-pointer"
          >
            <FolderUp className="w-4 h-4 shrink-0" />
            Chọn Thư mục
          </button>

          <button
            type="button"
            onClick={() => {
              if (showTextComposer) {
                setShowTextComposer(false);
              } else {
                openTextComposer();
              }
            }}
            className={`min-h-[44px] px-4 inline-flex items-center justify-center gap-2 rounded-xl border text-sm font-medium transition-colors whitespace-nowrap cursor-pointer ${
              showTextComposer
                ? 'border-[#0F62FE] dark:border-[#4589FF] bg-[#0F62FE]/10 dark:bg-[#4589FF]/15 text-[#0F62FE] dark:text-[#93C5FD]'
                : 'border-slate-300 dark:border-slate-700 bg-white dark:bg-[#121721] hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-100'
            }`}
          >
            <MessageSquareText className="w-4 h-4 shrink-0" />
            Gửi Văn bản
          </button>
        </div>
      </div>

      {/* Scanning Directory Notice */}
      {isScanning && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0B0E14] px-4 py-3 flex items-center gap-3 text-sm text-slate-700 dark:text-slate-200">
          <Loader2 className="w-4 h-4 animate-spin text-[#0F62FE] dark:text-[#4589FF] shrink-0" />
          <span>Đang quét cấu trúc file và thư mục con...</span>
        </div>
      )}

      {/* Active ZIP Packaging Progress */}
      {zipProgress.active && (
        <div className="rounded-xl border border-amber-200 dark:border-amber-900/70 bg-amber-50/70 dark:bg-amber-950/30 p-4 flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-sm font-medium text-amber-900 dark:text-amber-200 min-w-0">
              <FileArchive className="w-4 h-4 shrink-0" />
              <span className="truncate">{zipProgress.label}</span>
            </div>
            <span className="font-mono tabular-nums text-sm font-semibold text-amber-800 dark:text-amber-300 shrink-0">
              {zipProgress.percent}%
            </span>
          </div>

          <div className="w-full h-2 rounded-full bg-amber-200/70 dark:bg-amber-900/50 overflow-hidden">
            <div
              className="h-full bg-amber-500 transition-transform duration-150 ease-out origin-left"
              style={{ transform: `scaleX(${Math.max(0.02, zipProgress.percent / 100)})` }}
            />
          </div>

          {zipProgress.currentFile && (
            <div className="text-xs text-amber-800/80 dark:text-amber-300/80 font-mono truncate">
              {zipProgress.currentFile}
            </div>
          )}
        </div>
      )}

      {/* Multi-file Staging Bar (Individual vs ZIP) */}
      {stagedBatch && !zipProgress.active && (
        <div className="rounded-xl border border-[#0F62FE]/30 dark:border-[#4589FF]/40 bg-[#0F62FE]/5 dark:bg-[#4589FF]/10 p-4 flex flex-col gap-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                {stagedBatch.hasFolder
                  ? `Thư mục${stagedBatch.rootFolderName ? ` "${stagedBatch.rootFolderName}"` : ''} (${stagedBatch.files.length} file)`
                  : `Đã chọn ${stagedBatch.files.length} file`}
                <span className="mx-1.5 text-slate-400" aria-hidden="true">·</span>
                <span className="font-mono tabular-nums font-normal text-slate-600 dark:text-slate-300">
                  {formatBytes(stagedBatch.totalSize)}
                </span>
              </div>
              <div className="mt-1 text-xs text-slate-600 dark:text-slate-400 truncate">
                {stagedBatch.files
                  .slice(0, 4)
                  .map((f) => f.file.name)
                  .join(', ')}
                {stagedBatch.files.length > 4 && ` và ${stagedBatch.files.length - 4} file khác`}
              </div>
            </div>

            <button
              type="button"
              onClick={onClearStaged}
              aria-label="Bỏ chọn"
              className="p-1.5 rounded-lg text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-slate-200/60 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
            <button
              type="button"
              disabled={!isConnected}
              onClick={onSendStagedAsZip}
              className="min-h-[42px] px-4 inline-flex items-center justify-center gap-2 rounded-lg bg-[#0F62FE] dark:bg-[#4589FF] hover:bg-[#0353E9] dark:hover:bg-[#5E9CFF] disabled:opacity-45 text-white text-sm font-medium transition-colors whitespace-nowrap cursor-pointer"
            >
              <FileArchive className="w-4 h-4" />
              Gửi dạng ZIP (không nén)
            </button>
            <button
              type="button"
              disabled={!isConnected}
              onClick={onSendStagedIndividual}
              className="min-h-[42px] px-4 inline-flex items-center justify-center gap-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#121721] hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-45 text-slate-800 dark:text-slate-100 text-sm font-medium transition-colors whitespace-nowrap cursor-pointer"
            >
              <Send className="w-4 h-4" />
              Gửi lẻ từng file
            </button>
          </div>
          {!isConnected && (
            <div className="text-xs text-amber-700 dark:text-amber-400">
              Cần kết nối thiết bị nhận trước khi gửi.
            </div>
          )}
        </div>
      )}

      {/* Inline Quick Text Composer */}
      {showTextComposer && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0B0E14]/70 p-4 flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="quick-text-input"
              className="text-sm font-medium text-slate-800 dark:text-slate-200"
            >
              Tin nhắn nhanh
            </label>
            <button
              type="button"
              onClick={() => setShowTextComposer(false)}
              aria-label="Đóng khung tin nhắn"
              className="p-1 rounded-md text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <textarea
            id="quick-text-input"
            ref={textAreaRef}
            value={textDraft}
            onChange={(e) => setTextDraft(e.target.value)}
            onKeyDown={handleTextKeyDown}
            rows={3}
            placeholder="Dán liên kết, ghi chú hoặc đoạn văn bản cần gửi nhanh..."
            className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#121721] px-3 py-2.5 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 resize-y"
          />

          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-slate-500 dark:text-slate-400">
              Ctrl / Cmd + Enter để gửi nhanh
            </span>
            <button
              type="button"
              onClick={submitText}
              disabled={!isConnected || !textDraft.trim()}
              className="min-h-[40px] px-4 inline-flex items-center gap-2 rounded-lg bg-[#0F62FE] dark:bg-[#4589FF] hover:bg-[#0353E9] dark:hover:bg-[#5E9CFF] disabled:opacity-45 text-white text-sm font-medium transition-colors whitespace-nowrap cursor-pointer"
            >
              <Send className="w-4 h-4" />
              Gửi tin nhắn
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
