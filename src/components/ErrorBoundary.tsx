import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  message: string;
}

async function resetCachesAndReload(): Promise<void> {
  try {
    if ('serviceWorker' in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(registrations.map((reg) => reg.unregister()));
    }
  } catch {
    // Ignore
  }
  try {
    if (typeof caches !== 'undefined') {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
    }
  } catch {
    // Ignore
  }
  window.location.reload();
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = {
    hasError: false,
    message: '',
  };

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      message: error?.message || 'Đã xảy ra lỗi hiển thị không mong muốn.',
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('UI ErrorBoundary caught:', error, info.componentStack);
  }

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div className="min-h-screen flex items-center justify-center bg-[#F7F7F5] dark:bg-[#0B0E14] text-[#111827] dark:text-[#F3F4F6] p-6">
        <div className="w-full max-w-md rounded-2xl bg-white dark:bg-[#121721] border border-slate-200 dark:border-slate-800 p-6 flex flex-col items-center text-center gap-4 shadow-sm">
          <div className="w-12 h-12 rounded-2xl bg-rose-50 dark:bg-rose-950/50 text-rose-600 dark:text-rose-400 flex items-center justify-center">
            <AlertCircle className="w-6 h-6" />
          </div>
          <div className="space-y-1.5">
            <h1 className="text-lg font-semibold">Không thể hiển thị giao diện</h1>
            <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
              Có thể trình duyệt đang giữ bộ nhớ đệm cũ hoặc gặp lỗi tạm thời khi khởi chạy.
            </p>
            {this.state.message && (
              <p className="text-xs font-mono text-slate-500 dark:text-slate-400 break-words pt-1">
                {this.state.message}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={() => void resetCachesAndReload()}
            className="w-full min-h-[42px] px-4 inline-flex items-center justify-center gap-2 rounded-xl bg-[#0F62FE] dark:bg-[#4589FF] hover:bg-[#0353E9] text-white text-sm font-medium transition-colors cursor-pointer"
          >
            <RefreshCw className="w-4 h-4" />
            Tải lại &amp; làm mới bộ nhớ đệm
          </button>
        </div>
      </div>
    );
  }
}
