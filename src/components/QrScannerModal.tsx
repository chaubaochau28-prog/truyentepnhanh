import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import jsQR from 'jsqr';
import { Camera, ImageUp, RefreshCw, X, AlertCircle, Loader2 } from 'lucide-react';
import { extractRoomIdFromScan } from '../utils/format';

interface QrScannerModalProps {
  open: boolean;
  onClose: () => void;
  onScanRoom: (roomId: string) => void;
}

export function QrScannerModal({ open, onClose, onScanRoom }: QrScannerModalProps) {
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [cameraState, setCameraState] = useState<'starting' | 'active' | 'error'>('starting');
  const [errorText, setErrorText] = useState<string | null>(null);
  const [hintText, setHintText] = useState<string>('Hướng máy ảnh vào mã QR trên thiết bị kia');

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const handledRef = useRef(false);

  const stopStream = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const handleDecodedPayload = useCallback(
    (payload: string) => {
      if (handledRef.current) return;
      const roomId = extractRoomIdFromScan(payload);
      if (!roomId) {
        setHintText('Mã QR không hợp lệ — hãy quét mã phòng từ ứng dụng này.');
        return;
      }
      handledRef.current = true;
      stopStream();
      onScanRoom(roomId);
      onClose();
    },
    [onClose, onScanRoom, stopStream]
  );

  useEffect(() => {
    if (!open) {
      stopStream();
      handledRef.current = false;
      return;
    }

    let cancelled = false;
    handledRef.current = false;
    setCameraState('starting');
    setErrorText(null);
    setHintText('Hướng máy ảnh vào mã QR trên thiết bị kia');

    const startCamera = async () => {
      stopStream();

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        if (!cancelled) {
          setCameraState('error');
          setErrorText('Trình duyệt không hỗ trợ truy cập máy ảnh trực tiếp. Hãy dùng nút tải ảnh QR.');
        }
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: facingMode },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
          audio: false,
        });

        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        streamRef.current = stream;
        const video = videoRef.current;
        if (!video) return;

        video.srcObject = stream;
        video.setAttribute('playsinline', 'true');
        await video.play();

        if (!cancelled) {
          setCameraState('active');
        }

        const scanFrame = () => {
          if (cancelled || handledRef.current) return;
          const v = videoRef.current;
          const c = canvasRef.current;
          if (v && c && v.readyState === v.HAVE_ENOUGH_DATA && v.videoWidth > 0) {
            const width = v.videoWidth;
            const height = v.videoHeight;
            if (c.width !== width || c.height !== height) {
              c.width = width;
              c.height = height;
            }
            const ctx = c.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              ctx.drawImage(v, 0, 0, width, height);
              const imgData = ctx.getImageData(0, 0, width, height);
              const code = jsQR(imgData.data, imgData.width, imgData.height, {
                inversionAttempts: 'attemptBoth',
              });
              if (code && code.data) {
                handleDecodedPayload(code.data);
                return;
              }
            }
          }
          rafRef.current = requestAnimationFrame(scanFrame);
        };

        rafRef.current = requestAnimationFrame(scanFrame);
      } catch (err) {
        if (cancelled) return;
        setCameraState('error');
        const name = (err as { name?: string })?.name;
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
          setErrorText('Chưa được cấp quyền máy ảnh. Hãy cho phép camera trong trình duyệt hoặc chọn ảnh QR.');
        } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
          setErrorText('Không tìm thấy máy ảnh trên thiết bị này. Bạn có thể tải ảnh mã QR lên để kết nối.');
        } else {
          setErrorText('Không thể mở máy ảnh. Hãy thử đổi camera hoặc tải ảnh mã QR lên.');
        }
      }
    };

    void startCamera();

    return () => {
      cancelled = true;
      stopStream();
    };
  }, [facingMode, handleDecodedPayload, open, stopStream]);

  const handleImageUpload = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const canvas = canvasRef.current ?? document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(img, 0, 0);
        const imageData = ctx.getImageData(0, 0, img.width, img.height);
        const code = jsQR(imageData.data, imageData.width, imageData.height, {
          inversionAttempts: 'attemptBoth',
        });
        if (code && code.data) {
          handleDecodedPayload(code.data);
        } else {
          setHintText('Không đọc được mã QR trong ảnh này. Hãy thử ảnh rõ nét hơn.');
        }
      };
      if (typeof reader.result === 'string') {
        img.src = reader.result;
      }
    };
    reader.readAsDataURL(file);
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="qr-scanner-title"
      onClick={() => {
        stopStream();
        onClose();
      }}
    >
      <div
        className="w-full max-w-md rounded-2xl bg-white dark:bg-[#121721] border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 py-4 flex items-center justify-between border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <Camera className="w-5 h-5 text-[#0F62FE] dark:text-[#4589FF]" />
            <h2
              id="qr-scanner-title"
              className="text-base font-semibold text-slate-900 dark:text-slate-100"
            >
              Quét mã QR để kết nối
            </h2>
          </div>

          <button
            type="button"
            onClick={() => {
              stopStream();
              onClose();
            }}
            aria-label="Đóng trình quét QR"
            className="min-h-[36px] min-w-[36px] inline-flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Camera Viewfinder */}
        <div className="relative bg-slate-950 aspect-square w-full overflow-hidden flex items-center justify-center">
          <video
            ref={videoRef}
            muted
            playsInline
            className={`w-full h-full object-cover ${cameraState === 'active' ? 'opacity-100' : 'opacity-0'}`}
          />
          <canvas ref={canvasRef} className="hidden" />

          {/* Viewfinder Frame */}
          {cameraState === 'active' && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <div className="w-56 h-56 sm:w-64 sm:h-64 relative rounded-2xl border-2 border-white/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.42)]">
                <span className="absolute -top-0.5 -left-0.5 w-7 h-7 border-t-4 border-l-4 border-[#4589FF] rounded-tl-xl" />
                <span className="absolute -top-0.5 -right-0.5 w-7 h-7 border-t-4 border-r-4 border-[#4589FF] rounded-tr-xl" />
                <span className="absolute -bottom-0.5 -left-0.5 w-7 h-7 border-b-4 border-l-4 border-[#4589FF] rounded-bl-xl" />
                <span className="absolute -bottom-0.5 -right-0.5 w-7 h-7 border-b-4 border-r-4 border-[#4589FF] rounded-br-xl" />
              </div>
            </div>
          )}

          {cameraState === 'starting' && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-white/90 text-sm">
              <Loader2 className="w-7 h-7 animate-spin text-[#4589FF]" />
              <span>Đang mở máy ảnh...</span>
            </div>
          )}

          {cameraState === 'error' && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center text-white/90">
              <AlertCircle className="w-8 h-8 text-amber-400" />
              <p className="text-sm leading-relaxed">{errorText}</p>
            </div>
          )}
        </div>

        {/* Footer Controls */}
        <div className="p-4 sm:p-5 flex flex-col gap-3">
          <p className="text-xs text-center text-slate-500 dark:text-slate-400">{hintText}</p>

          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            onChange={handleImageUpload}
            className="hidden"
          />

          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => setFacingMode((prev) => (prev === 'environment' ? 'user' : 'environment'))}
              className="min-h-[42px] px-3 inline-flex items-center justify-center gap-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 hover:bg-slate-100 dark:hover:bg-slate-800 text-sm font-medium text-slate-800 dark:text-slate-100 transition-colors whitespace-nowrap cursor-pointer"
            >
              <RefreshCw className="w-4 h-4" />
              Đổi camera
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="min-h-[42px] px-3 inline-flex items-center justify-center gap-2 rounded-xl bg-[#0F62FE] dark:bg-[#4589FF] hover:bg-[#0353E9] dark:hover:bg-[#5E9CFF] text-white text-sm font-medium transition-colors whitespace-nowrap cursor-pointer"
            >
              <ImageUp className="w-4 h-4" />
              Chọn ảnh QR
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
