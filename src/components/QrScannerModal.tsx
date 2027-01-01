import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import jsQR from 'jsqr';
import { AlertCircle, Camera, CheckCircle2, ImageUp, Loader2, RefreshCw, X } from 'lucide-react';
import { extractRoomIdFromScan } from '../utils/format';
import { extractPairPayloadFromScan } from '../utils/pairingStore';

interface QrScannerModalProps {
  open: boolean;
  onClose: () => void;
  onScanRoom: (roomId: string) => void;
  onScanPair?: (pairId: string, pin: string, transportId?: string) => void;
}

interface BarcodeDetectorLike {
  detect: (source: ImageBitmapSource) => Promise<Array<{ rawValue?: string }>>;
}

interface BarcodeDetectorConstructorLike {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
  getSupportedFormats?: () => Promise<string[]>;
}

const CROP_SCAN_SIZE = 400; // ~5.8x fewer pixels than 1280x720 for fast jsQR scanning
const FULL_SCAN_MAX_WIDTH = 480;
const UPLOAD_MAX_DIM = 1000;

type DecodedQrResult =
  | { kind: 'pair'; pairId: string; pin: string; transportId?: string }
  | { kind: 'room'; roomId: string };

async function createNativeQrDetector(): Promise<BarcodeDetectorLike | null> {
  if (typeof window === 'undefined') return null;
  const Ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorConstructorLike })
    .BarcodeDetector;
  if (!Ctor) return null;

  try {
    if (typeof Ctor.getSupportedFormats === 'function') {
      const formats = await Ctor.getSupportedFormats();
      if (!formats.includes('qr_code')) return null;
    }
    return new Ctor({ formats: ['qr_code'] });
  } catch {
    return null;
  }
}

export function QrScannerModal({ open, onClose, onScanRoom, onScanPair }: QrScannerModalProps) {
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [cameraState, setCameraState] = useState<'starting' | 'active' | 'error'>('starting');
  const [detectedFlash, setDetectedFlash] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [hintText, setHintText] = useState<string>(
    'Hướng máy ảnh vào mã QR — ứng dụng sẽ tự động kết nối ngay'
  );

  // Keep parent callbacks in refs so parent re-renders NEVER tear down and restart the camera stream
  const onCloseRef = useRef(onClose);
  const onScanRoomRef = useRef(onScanRoom);
  const onScanPairRef = useRef(onScanPair);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    onScanRoomRef.current = onScanRoom;
  }, [onScanRoom]);

  useEffect(() => {
    onScanPairRef.current = onScanPair;
  }, [onScanPair]);

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const handledRef = useRef(false);

  const stopStream = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    ctxRef.current = null;
  }, []);

  const commitDecodedResult = useCallback((result: DecodedQrResult) => {
    if (handledRef.current) return;
    handledRef.current = true;
    setDetectedFlash(true);

    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }

    closeTimerRef.current = setTimeout(() => {
      if (result.kind === 'pair' && onScanPairRef.current) {
        onScanPairRef.current(result.pairId, result.pin, result.transportId);
      } else if (result.kind === 'room') {
        onScanRoomRef.current(result.roomId);
      }
      onCloseRef.current();
    }, 120);
  }, []);

  const handleDecodedPayload = useCallback(
    (payload: string) => {
      if (handledRef.current) return;
      const pairPayload = extractPairPayloadFromScan(payload);
      if (pairPayload && onScanPairRef.current) {
        commitDecodedResult({
          kind: 'pair',
          pairId: pairPayload.pairId,
          pin: pairPayload.pin,
          transportId: pairPayload.transportId,
        });
        return;
      }

      const roomId = extractRoomIdFromScan(payload);
      if (roomId) {
        commitDecodedResult({ kind: 'room', roomId });
        return;
      }

      setHintText('Mã QR không hợp lệ — hãy quét mã ghép đôi hoặc mã phòng từ ứng dụng này.');
    },
    [commitDecodedResult]
  );

  useEffect(() => {
    if (!open) {
      stopStream();
      handledRef.current = false;
      setDetectedFlash(false);
      return;
    }

    let cancelled = false;
    handledRef.current = false;
    setDetectedFlash(false);
    setCameraState('starting');
    setErrorText(null);
    setHintText('Hướng máy ảnh vào mã QR — ứng dụng sẽ tự động kết nối ngay');

    const acquireStream = async (): Promise<MediaStream> => {
      try {
        return await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: facingMode },
            width: { ideal: 960 },
            height: { ideal: 720 },
          },
          audio: false,
        });
      } catch (err) {
        const name = (err as { name?: string })?.name;
        if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
          return navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        }
        throw err;
      }
    };

    const startCamera = async () => {
      stopStream();

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        if (!cancelled) {
          setCameraState('error');
          setErrorText(
            'Trình duyệt không hỗ trợ truy cập máy ảnh trực tiếp. Hãy dùng nút chọn ảnh QR.'
          );
        }
        return;
      }

      try {
        const [stream, nativeDetector] = await Promise.all([
          acquireStream(),
          createNativeQrDetector(),
        ]);

        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        const videoTrack = stream.getVideoTracks()[0];
        if (videoTrack && typeof videoTrack.applyConstraints === 'function') {
          try {
            await videoTrack.applyConstraints({
              advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet],
            });
          } catch {
            // Ignore unsupported focusMode constraint
          }
        }

        streamRef.current = stream;
        const video = videoRef.current;
        if (!video) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        video.srcObject = stream;
        video.setAttribute('playsinline', 'true');
        video.setAttribute('webkit-playsinline', 'true');
        try {
          await video.play();
        } catch {
          // iOS Safari may briefly defer autoplay until metadata arrives
        }

        if (!cancelled) {
          setCameraState('active');
        }

        let nativeBusy = false;
        let frameCounter = 0;

        const scanWithJsQr = (v: HTMLVideoElement, c: HTMLCanvasElement): string | null => {
          const vw = v.videoWidth;
          const vh = v.videoHeight;
          if (!vw || !vh) return null;

          if (!ctxRef.current) {
            ctxRef.current = c.getContext('2d', { willReadFrequently: true });
          }
          const ctx = ctxRef.current;
          if (!ctx) return null;

          const scanFullFrame = frameCounter % 5 === 4;
          frameCounter += 1;

          if (scanFullFrame) {
            const scale = Math.min(1, FULL_SCAN_MAX_WIDTH / vw);
            const dw = Math.max(1, Math.round(vw * scale));
            const dh = Math.max(1, Math.round(vh * scale));
            if (c.width !== dw || c.height !== dh) {
              c.width = dw;
              c.height = dh;
            }
            ctx.drawImage(v, 0, 0, dw, dh);
            const imgData = ctx.getImageData(0, 0, dw, dh);
            const code = jsQR(imgData.data, dw, dh, { inversionAttempts: 'dontInvert' });
            return code?.data ?? null;
          }

          const side = Math.round(Math.min(vw, vh) * 0.72);
          const sx = Math.round((vw - side) / 2);
          const sy = Math.round((vh - side) / 2);
          const target = Math.min(CROP_SCAN_SIZE, side);

          if (c.width !== target || c.height !== target) {
            c.width = target;
            c.height = target;
          }
          ctx.drawImage(v, sx, sy, side, side, 0, 0, target, target);
          const imgData = ctx.getImageData(0, 0, target, target);
          const code = jsQR(imgData.data, target, target, { inversionAttempts: 'dontInvert' });
          return code?.data ?? null;
        };

        const scanFrame = () => {
          if (cancelled || handledRef.current) return;
          const v = videoRef.current;
          const c = canvasRef.current;

          if (v && v.readyState >= v.HAVE_CURRENT_DATA && v.videoWidth > 0) {
            if (nativeDetector) {
              if (!nativeBusy) {
                nativeBusy = true;
                nativeDetector
                  .detect(v)
                  .then((barcodes) => {
                    nativeBusy = false;
                    if (cancelled || handledRef.current) return;
                    const hit = barcodes.find((b) => b.rawValue && b.rawValue.length > 0);
                    if (hit?.rawValue) {
                      handleDecodedPayload(hit.rawValue);
                      return;
                    }
                    if (c && frameCounter % 12 === 0) {
                      const fallbackHit = scanWithJsQr(v, c);
                      if (fallbackHit) handleDecodedPayload(fallbackHit);
                    } else {
                      frameCounter += 1;
                    }
                  })
                  .catch(() => {
                    nativeBusy = false;
                    if (c && !cancelled && !handledRef.current) {
                      const fallbackHit = scanWithJsQr(v, c);
                      if (fallbackHit) handleDecodedPayload(fallbackHit);
                    }
                  });
              }
            } else if (c) {
              const hit = scanWithJsQr(v, c);
              if (hit) {
                handleDecodedPayload(hit);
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
          setErrorText(
            'Chưa được cấp quyền máy ảnh. Hãy cho phép camera trong trình duyệt hoặc chọn ảnh QR.'
          );
        } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
          setErrorText(
            'Không tìm thấy máy ảnh trên thiết bị này. Bạn có thể tải ảnh mã QR lên để kết nối.'
          );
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
        const maxSide = Math.max(img.width, img.height);
        const scale = maxSide > UPLOAD_MAX_DIM ? UPLOAD_MAX_DIM / maxSide : 1;
        const dw = Math.max(1, Math.round(img.width * scale));
        const dh = Math.max(1, Math.round(img.height * scale));
        canvas.width = dw;
        canvas.height = dh;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, dw, dh);
        const imageData = ctx.getImageData(0, 0, dw, dh);
        const code = jsQR(imageData.data, dw, dh, {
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
        onCloseRef.current();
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
              onCloseRef.current();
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
            autoPlay
            muted
            playsInline
            className={`w-full h-full object-cover ${cameraState === 'active' ? 'opacity-100' : 'opacity-0'}`}
          />
          <canvas ref={canvasRef} className="hidden" />

          {/* Viewfinder Frame */}
          {cameraState === 'active' && !detectedFlash && (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
              <div className="absolute top-3 left-4 right-4 flex justify-center">
                <div className="px-3 py-1 rounded-full bg-black/60 text-white/95 text-xs font-medium backdrop-blur-md">
                  Đưa mã QR vào khung — tự động kết nối
                </div>
              </div>

              <div className="w-60 h-60 sm:w-64 sm:h-64 relative rounded-2xl border-2 border-white/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.42)] overflow-hidden">
                <span className="absolute -top-0.5 -left-0.5 w-7 h-7 border-t-4 border-l-4 border-[#4589FF] rounded-tl-xl" />
                <span className="absolute -top-0.5 -right-0.5 w-7 h-7 border-t-4 border-r-4 border-[#4589FF] rounded-tr-xl" />
                <span className="absolute -bottom-0.5 -left-0.5 w-7 h-7 border-b-4 border-l-4 border-[#4589FF] rounded-bl-xl" />
                <span className="absolute -bottom-0.5 -right-0.5 w-7 h-7 border-b-4 border-r-4 border-[#4589FF] rounded-br-xl" />
              </div>
            </div>
          )}

          {detectedFlash && (
            <div className="absolute inset-0 bg-emerald-500/25 flex flex-col items-center justify-center gap-2 text-white">
              <CheckCircle2 className="w-14 h-14 text-emerald-400" />
              <span className="text-sm font-semibold">Đã thấy mã QR — đang kết nối ngay!</span>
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
              onClick={() =>
                setFacingMode((prev) => (prev === 'environment' ? 'user' : 'environment'))
              }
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
