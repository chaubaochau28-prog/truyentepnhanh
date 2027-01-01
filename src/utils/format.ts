const ROOM_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export const PEER_PREFIX = 'truyenfilenoibo-';

export function generateRoomId(length = 6): string {
  const bytes = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let result = '';
  for (let i = 0; i < length; i++) {
    result += ROOM_CHARS[bytes[i] % ROOM_CHARS.length];
  }
  return result;
}

export function normalizeRoomId(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 12);
}

export function createTransferId(): string {
  // Always produces an exact 36-char ASCII UUID string for fixed-length binary chunk headers
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const k = 1024;
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  const value = bytes / Math.pow(k, i);
  return `${value >= 100 || i === 0 ? value.toFixed(0) : value.toFixed(value >= 10 ? 1 : 2)} ${units[i]}`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 MB/s';
  if (bytesPerSec < 1024 * 1024) {
    return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
  }
  return `${(bytesPerSec / (1024 * 1024)).toFixed(bytesPerSec >= 10 * 1024 * 1024 ? 1 : 2)} MB/s`;
}

export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '--';
  if (seconds < 1) return '< 1 giây';
  if (seconds < 60) return `${Math.ceil(seconds)} giây`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.ceil(seconds % 60);
  if (mins < 60) return `${mins}p ${secs.toString().padStart(2, '0')}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}g ${remMins}p`;
}

export function formatClock(timestamp: number): string {
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(timestamp));
  } catch {
    return '';
  }
}

export function formatDateTime(timestamp: number): string {
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(timestamp));
  } catch {
    return '';
  }
}

export function buildZipTimestampName(prefix = 'BoTep'): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  return `${prefix}_${y}${m}${d}_${hh}${mm}.zip`;
}

export function sanitizeZipName(name: string): string {
  const cleaned = name.trim().replace(/[<>:"/\\|?*\x00-\x1F]/g, '_');
  if (!cleaned) return buildZipTimestampName('ThuMuc');
  return cleaned.toLowerCase().endsWith('.zip') ? cleaned : `${cleaned}.zip`;
}

export function detectDeviceName(): string {
  if (typeof navigator === 'undefined') return 'Thiết bị';
  const ua = navigator.userAgent;
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) {
    return /Mobile/i.test(ua) ? 'Điện thoại Android' : 'Máy tính bảng Android';
  }
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Máy tính Mac';
  if (/Windows/i.test(ua)) return 'Máy tính Windows';
  if (/Linux/i.test(ua)) return 'Máy tính Linux';
  return 'Trình duyệt web';
}

export function detectDeviceType(): 'mobile' | 'tablet' | 'desktop' {
  if (typeof navigator === 'undefined') return 'desktop';
  const ua = navigator.userAgent;
  if (/iPad/i.test(ua)) return 'tablet';
  if (/Android/i.test(ua) && !/Mobile/i.test(ua)) return 'tablet';
  if (/iPhone|iPod|Android.*Mobile|Mobile/i.test(ua)) return 'mobile';
  return 'desktop';
}

export function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  // iPadOS 13+ reports Macintosh in UA with touch support
  return /Macintosh/i.test(ua) && navigator.maxTouchPoints > 1;
}

export function isIosDeviceName(name?: string | null): boolean {
  if (!name) return false;
  return /\b(iphone|ipad|ipod|ios)\b/i.test(name);
}

export function extractRoomIdFromScan(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Try parsing as URL with ?room=<ID>
  try {
    const parsed = new URL(trimmed);
    const param = parsed.searchParams.get('room');
    if (param) {
      const normalized = normalizeRoomId(param);
      if (normalized.length >= 4) return normalized;
    }
  } catch {
    // Not a full URL; check query pattern or raw room code
  }

  const queryMatch = trimmed.match(/[?&]room=([A-Za-z0-9]+)/i);
  if (queryMatch && queryMatch[1]) {
    const normalized = normalizeRoomId(queryMatch[1]);
    if (normalized.length >= 4) return normalized;
  }

  // Fallback: direct room code string (e.g. AB12CD)
  const direct = normalizeRoomId(trimmed);
  if (/^[A-Z0-9]{4,12}$/.test(direct) && !trimmed.includes(' ')) {
    return direct;
  }

  return null;
}

export function isImageMime(mimeType: string, name: string): boolean {
  if (mimeType && mimeType.startsWith('image/')) return true;
  return /\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(name);
}

export function triggerFileDownload(blobUrl: string, fileName: string): void {
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
  }, 100);
}
