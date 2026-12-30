import { useState } from 'react';
import { Download, Share, X } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

export function PWAInstallButton() {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);

  // Already running as an installed standalone app
  if (isInstalled) {
    return null;
  }

  const handleClick = () => {
    if (isInstallable) {
      void install();
    } else {
      setShowGuide(true);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={handleClick}
        title="Cài ứng dụng ra màn hình chính"
        aria-label="Cài ứng dụng ra màn hình chính"
        className="min-h-[40px] px-2.5 sm:px-3 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#121721] text-xs sm:text-sm font-medium text-[#0F62FE] dark:text-[#60A5FA] hover:bg-slate-50 dark:hover:bg-slate-800/80 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
      >
        <Download className="w-4 h-4 shrink-0" />
        <span className="hidden lg:inline">Cài ứng dụng</span>
      </button>

      {showGuide && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-xs p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="pwa-guide-title"
          onClick={() => setShowGuide(false)}
        >
          <div
            className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#121721] border border-slate-200 dark:border-slate-800 p-5 sm:p-6 shadow-xl flex flex-col gap-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <h3
                id="pwa-guide-title"
                className="text-base font-semibold text-slate-900 dark:text-slate-100"
              >
                Cài ra màn hình chính
              </h3>
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                aria-label="Đóng hướng dẫn"
                className="p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {isIOS ? (
              <div className="text-sm text-slate-600 dark:text-slate-300 space-y-2.5 leading-relaxed">
                <p className="flex items-start gap-2">
                  <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">1.</span>
                  <span>
                    Trên Safari, nhấn nút <strong className="inline-flex items-center gap-1 font-semibold text-slate-900 dark:text-slate-100"><Share className="w-3.5 h-3.5 inline" /> Chia sẻ</strong> ở thanh công cụ.
                  </span>
                </p>
                <p className="flex items-start gap-2">
                  <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">2.</span>
                  <span>
                    Cuộn xuống và chọn <strong className="font-semibold text-slate-900 dark:text-slate-100">Thêm vào Màn hình chính</strong> (Add to Home Screen).
                  </span>
                </p>
              </div>
            ) : (
              <div className="text-sm text-slate-600 dark:text-slate-300 space-y-2.5 leading-relaxed">
                <p>
                  • <strong className="font-semibold text-slate-900 dark:text-slate-100">Android (Chrome):</strong> Nhấn menu ⋮ góc trên → chọn <em>Cài đặt ứng dụng</em> hoặc <em>Thêm vào màn hình chính</em>.
                </p>
                <p>
                  • <strong className="font-semibold text-slate-900 dark:text-slate-100">Máy tính (Chrome / Edge):</strong> Nhấn biểu tượng cài đặt ở cuối thanh địa chỉ → chọn <em>Cài đặt</em>.
                </p>
                <p>
                  • <strong className="font-semibold text-slate-900 dark:text-slate-100">Mac (Safari):</strong> Chọn menu <em>File → Add to Dock</em>.
                </p>
              </div>
            )}

            <button
              type="button"
              onClick={() => setShowGuide(false)}
              className="w-full min-h-[42px] rounded-xl bg-[#0F62FE] dark:bg-[#4589FF] hover:bg-[#0353E9] dark:hover:bg-[#5E9CFF] text-white text-sm font-medium transition-colors cursor-pointer"
            >
              Đã hiểu
            </button>
          </div>
        </div>
      )}
    </>
  );
}
