import { Loader2, LogOut, Moon, Sun } from 'lucide-react';
import type { User } from 'firebase/auth';
import type { ConnectionState } from '../types/transfer';
import { PWAInstallButton } from './PWAInstallButton';

interface HeaderProps {
  connectionState: ConnectionState;
  isZipping: boolean;
  isTransferring: boolean;
  darkMode: boolean;
  user: User | null;
  isSigningIn: boolean;
  onToggleTheme: () => void;
  onSignIn: () => void;
  onSignOut: () => void;
}

const STATUS_META: Record<
  ConnectionState,
  { label: string; dotClass: string; textClass: string }
> = {
  initializing: {
    label: 'Đang khởi tạo',
    dotClass: 'bg-amber-500',
    textClass: 'text-amber-700 dark:text-amber-400',
  },
  waiting: {
    label: 'Đang chờ thiết bị',
    dotClass: 'bg-amber-500',
    textClass: 'text-slate-600 dark:text-slate-300',
  },
  connecting: {
    label: 'Đang kết nối',
    dotClass: 'bg-[#0F62FE] dark:bg-[#4589FF] animate-pulse',
    textClass: 'text-[#0F62FE] dark:text-[#4589FF]',
  },
  connected: {
    label: 'Đã kết nối',
    dotClass: 'bg-emerald-500',
    textClass: 'text-emerald-700 dark:text-emerald-400',
  },
  disconnected: {
    label: 'Mất kết nối',
    dotClass: 'bg-slate-400',
    textClass: 'text-slate-600 dark:text-slate-400',
  },
  error: {
    label: 'Lỗi kết nối',
    dotClass: 'bg-rose-500',
    textClass: 'text-rose-700 dark:text-rose-400',
  },
};

function GoogleMark() {
  return (
    <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
      />
      <path
        fill="#34A853"
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
      />
      <path
        fill="#FBBC05"
        d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
      />
      <path
        fill="#EA4335"
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
      />
    </svg>
  );
}

export function Header({
  connectionState,
  isZipping,
  isTransferring,
  darkMode,
  user,
  isSigningIn,
  onToggleTheme,
  onSignIn,
  onSignOut,
}: HeaderProps) {
  let label = STATUS_META[connectionState].label;
  let dotClass = STATUS_META[connectionState].dotClass;
  let textClass = STATUS_META[connectionState].textClass;

  if (isZipping) {
    label = 'Đang nén ZIP';
    dotClass = 'bg-amber-500 animate-pulse';
    textClass = 'text-amber-700 dark:text-amber-400';
  } else if (isTransferring) {
    label = 'Đang truyền';
    dotClass = 'bg-[#0F62FE] dark:bg-[#4589FF] animate-pulse';
    textClass = 'text-[#0F62FE] dark:text-[#4589FF]';
  }

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200/80 dark:border-slate-800/80 bg-[#F7F7F5]/90 dark:bg-[#0B0E14]/90 backdrop-blur-md">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 h-14 sm:h-16 flex items-center justify-between gap-3 sm:gap-6">
        <a
          href="./"
          className="text-sm sm:text-lg font-semibold tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap truncate min-w-0"
        >
          Truyền File thư mục nội bộ
        </a>

        <div
          className="hidden md:flex items-center gap-2 text-sm font-medium whitespace-nowrap shrink-0"
          role="status"
          aria-live="polite"
        >
          <span className={`w-2 h-2 rounded-full shrink-0 ${dotClass}`} aria-hidden="true" />
          <span className={textClass}>{label}</span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {user ? (
            <div className="flex items-center gap-2">
              <div className="hidden sm:flex items-center gap-2 pr-1">
                {user.photoURL ? (
                  <img
                    src={user.photoURL}
                    alt={user.displayName || 'Avatar'}
                    referrerPolicy="no-referrer"
                    className="w-7 h-7 rounded-full border border-slate-200 dark:border-slate-700 object-cover"
                  />
                ) : (
                  <div className="w-7 h-7 rounded-full bg-[#0F62FE] text-white text-xs font-semibold flex items-center justify-center">
                    {(user.displayName || 'U').charAt(0).toUpperCase()}
                  </div>
                )}
                <span className="text-xs font-medium text-slate-700 dark:text-slate-200 max-w-[120px] truncate">
                  {user.displayName || 'Tài khoản'}
                </span>
              </div>

              <button
                type="button"
                onClick={onSignOut}
                title="Đăng xuất Google"
                aria-label="Đăng xuất Google"
                className="min-h-[40px] px-2.5 sm:px-3 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#121721] text-xs sm:text-sm font-medium text-slate-700 dark:text-slate-200 hover:text-rose-600 dark:hover:text-rose-400 hover:border-rose-200 dark:hover:border-rose-900 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <LogOut className="w-4 h-4" />
                <span className="hidden sm:inline">Đăng xuất</span>
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={onSignIn}
              disabled={isSigningIn}
              className="min-h-[40px] px-2.5 sm:px-3 inline-flex items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#121721] text-xs sm:text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800/80 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {isSigningIn ? (
                <Loader2 className="w-4 h-4 animate-spin text-[#0F62FE]" />
              ) : (
                <GoogleMark />
              )}
              <span className="hidden sm:inline">Đăng nhập Google</span>
              <span className="sm:hidden">Đăng nhập</span>
            </button>
          )}

          <PWAInstallButton />

          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={darkMode ? 'Chuyển sang giao diện sáng' : 'Chuyển sang giao diện tối'}
            title={darkMode ? 'Chế độ sáng' : 'Chế độ tối'}
            className="min-h-[40px] min-w-[40px] px-2.5 inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#121721] text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800/80 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
        </div>
      </div>
    </header>
  );
}
