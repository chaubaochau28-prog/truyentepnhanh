import type { DeviceIdentity, PairedDevice } from '../types/transfer';
import { detectDeviceName, detectDeviceType, isIosDevice, isIosDeviceName } from './format';

export const IDENTITY_STORAGE_KEY = '2cdrop_identity';
export const PAIRED_DEVICES_STORAGE_KEY = '2cdrop_paired_devices';
export const TAB_LOCK_CHANNEL_NAME = '2cdrop_tab_lock';
export const PAIRING_PIN_TTL_MS = 5 * 60 * 1000; // 5 minutes (also auto-renews while QR is open)

const URL_SAFE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function generateUrlSafeRandom(length = 10): string {
  const bytes = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += URL_SAFE_CHARS[bytes[i] % URL_SAFE_CHARS.length];
  }
  return out;
}

export function generatePairingPin(): string {
  const bytes = new Uint32Array(1);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    bytes[0] = Math.floor(Math.random() * 1_000_000);
  }
  return String(bytes[0] % 1_000_000).padStart(6, '0');
}

export function generateTrustToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${generateUrlSafeRandom(16)}-${generateUrlSafeRandom(16)}`;
}

function normalizeBinaryDeviceType(raw: unknown): 'desktop' | 'mobile' {
  if (raw === 'mobile' || raw === 'tablet') return 'mobile';
  if (raw === 'desktop') return 'desktop';
  const detected = detectDeviceType();
  return detected === 'desktop' ? 'desktop' : 'mobile';
}

export function loadOrCreateIdentity(): DeviceIdentity {
  if (typeof window !== 'undefined') {
    try {
      const raw = localStorage.getItem(IDENTITY_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<DeviceIdentity>;
        if (
          typeof parsed.deviceId === 'string' &&
          parsed.deviceId.startsWith('2cdrop-') &&
          parsed.deviceId.length >= 12
        ) {
          const identity: DeviceIdentity = {
            deviceId: parsed.deviceId,
            deviceName:
              typeof parsed.deviceName === 'string' && parsed.deviceName.trim()
                ? parsed.deviceName.trim().slice(0, 40)
                : detectDeviceName(),
            deviceType: normalizeBinaryDeviceType(parsed.deviceType),
            isIos: parsed.isIos === true || isIosDevice(),
          };
          return identity;
        }
      }
    } catch {
      // Fall through to creating a fresh identity
    }
  }

  const fresh: DeviceIdentity = {
    deviceId: `2cdrop-${generateUrlSafeRandom(10)}`,
    deviceName: detectDeviceName(),
    deviceType: detectDeviceType() === 'desktop' ? 'desktop' : 'mobile',
    isIos: isIosDevice(),
  };

  try {
    localStorage.setItem(IDENTITY_STORAGE_KEY, JSON.stringify(fresh));
  } catch {
    // Ignore storage errors
  }

  return fresh;
}

export function saveIdentity(identity: DeviceIdentity): DeviceIdentity {
  const sanitized: DeviceIdentity = {
    deviceId: identity.deviceId,
    deviceName: identity.deviceName.trim().slice(0, 40) || detectDeviceName(),
    deviceType: normalizeBinaryDeviceType(identity.deviceType),
    isIos: identity.isIos === true || isIosDevice(),
  };
  try {
    localStorage.setItem(IDENTITY_STORAGE_KEY, JSON.stringify(sanitized));
  } catch {
    // Ignore storage errors
  }
  return sanitized;
}

export function isEphemeralIosPair(
  device: Pick<PairedDevice, 'name' | 'isIos'>
): boolean {
  return isIosDevice() || device.isIos === true || isIosDeviceName(device.name);
}

export function loadPairedDevices(): PairedDevice[] {
  if (typeof window === 'undefined') return [];
  try {
    // On iOS, never load or retain paired devices across sessions
    if (isIosDevice()) {
      localStorage.removeItem(PAIRED_DEVICES_STORAGE_KEY);
      return [];
    }
    const raw = localStorage.getItem(PAIRED_DEVICES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const normalized = parsed
      .filter((item): item is PairedDevice => {
        if (!item || typeof item !== 'object') return false;
        const d = item as Partial<PairedDevice>;
        return (
          typeof d.peerId === 'string' &&
          d.peerId.trim().length > 0 &&
          typeof d.trustToken === 'string' &&
          d.trustToken.trim().length > 0
        );
      })
      .map((d): PairedDevice => {
        const name =
          typeof d.name === 'string' && d.name.trim()
            ? d.name.trim().slice(0, 40)
            : 'Thiết bị đã ghép đôi';
        const inferredIos = d.isIos === true || isIosDeviceName(name);
        return {
          peerId: d.peerId.trim(),
          name,
          deviceType: d.deviceType === 'mobile' ? 'mobile' : 'desktop',
          trustToken: d.trustToken,
          autoAccept: d.autoAccept !== false,
          lastConnected: typeof d.lastConnected === 'number' ? d.lastConnected : Date.now(),
          ...(d.source === 'qr' || d.source === 'lan' ? { source: d.source } : {}),
          ...(typeof d.lastTransportId === 'string' && d.lastTransportId.trim().startsWith('2cdrop-')
            ? { lastTransportId: d.lastTransportId.trim() }
            : {}),
          ...(inferredIos ? { isIos: true } : {}),
        };
      });
    // Remove any previously saved iOS partners so they require manual pairing on future opens
    const cleaned = normalized.filter((d) => !isEphemeralIosPair(d));
    if (cleaned.length !== normalized.length) {
      savePairedDevices(cleaned);
    }
    return cleaned;
  } catch {
    return [];
  }
}

export function savePairedDevices(devices: PairedDevice[]): void {
  try {
    const persistable = isIosDevice()
      ? []
      : devices.filter((d) => !isEphemeralIosPair(d));
    if (persistable.length === 0) {
      localStorage.removeItem(PAIRED_DEVICES_STORAGE_KEY);
    } else {
      localStorage.setItem(PAIRED_DEVICES_STORAGE_KEY, JSON.stringify(persistable));
    }
  } catch {
    // Ignore storage errors
  }
}

export function upsertPairedDevice(
  current: PairedDevice[],
  entry: PairedDevice
): PairedDevice[] {
  const existing = current.find((d) => d.peerId === entry.peerId);
  const next = current.filter((d) => d.peerId !== entry.peerId);
  const resolvedSource = entry.source ?? existing?.source;
  const resolvedTransport =
    entry.lastTransportId !== undefined ? entry.lastTransportId : existing?.lastTransportId;
  const resolvedName = entry.name.trim().slice(0, 40) || 'Thiết bị đã ghép đôi';
  const resolvedIsIos =
    entry.isIos === true || existing?.isIos === true || isIosDeviceName(resolvedName);
  next.unshift({
    ...entry,
    name: resolvedName,
    deviceType: entry.deviceType === 'mobile' ? 'mobile' : 'desktop',
    autoAccept: entry.autoAccept !== false,
    lastConnected: entry.lastConnected || Date.now(),
    ...(resolvedSource ? { source: resolvedSource } : {}),
    ...(resolvedTransport && resolvedTransport.startsWith('2cdrop-')
      ? { lastTransportId: resolvedTransport }
      : {}),
    ...(resolvedIsIos ? { isIos: true } : {}),
  });
  // savePairedDevices strips iOS-involved entries from localStorage while keeping them in memory for the active session
  savePairedDevices(next);
  return next;
}

export function removePairedDevice(current: PairedDevice[], peerId: string): PairedDevice[] {
  const next = current.filter((d) => d.peerId !== peerId);
  savePairedDevices(next);
  return next;
}

export function buildPairUrl(deviceId: string, pin: string, transportId?: string): string {
  if (typeof window === 'undefined') return '';
  const base = `${window.location.origin}/?pair=${encodeURIComponent(deviceId)}&pin=${encodeURIComponent(pin)}`;
  if (transportId && transportId !== deviceId) {
    return `${base}&tid=${encodeURIComponent(transportId)}`;
  }
  return base;
}

export function extractPairPayloadFromScan(
  raw: string
): { pairId: string; pin: string; transportId?: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    const pairId = parsed.searchParams.get('pair')?.trim();
    const pin = parsed.searchParams.get('pin')?.trim();
    const transportId = parsed.searchParams.get('tid')?.trim() || undefined;
    if (pairId && pin && /^\d{6}$/.test(pin)) {
      return { pairId, pin, ...(transportId ? { transportId } : {}) };
    }
  } catch {
    // Check regex fallback for relative/query payloads
  }

  const pairMatch = trimmed.match(/[?&]pair=([^&#\s]+)/i);
  const pinMatch = trimmed.match(/[?&]pin=(\d{6})/i);
  const tidMatch = trimmed.match(/[?&]tid=([^&#\s]+)/i);
  if (pairMatch?.[1] && pinMatch?.[1]) {
    try {
      const transportId = tidMatch?.[1] ? decodeURIComponent(tidMatch[1]) : undefined;
      return {
        pairId: decodeURIComponent(pairMatch[1]),
        pin: pinMatch[1],
        ...(transportId ? { transportId } : {}),
      };
    } catch {
      return {
        pairId: pairMatch[1],
        pin: pinMatch[1],
        ...(tidMatch?.[1] ? { transportId: tidMatch[1] } : {}),
      };
    }
  }

  return null;
}

export function cleanPairParamsFromUrl(): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  if (!url.searchParams.has('pair') && !url.searchParams.has('pin') && !url.searchParams.has('tid')) return;
  url.searchParams.delete('pair');
  url.searchParams.delete('pin');
  url.searchParams.delete('tid');
  const nextSearch = url.searchParams.toString();
  const cleanUrl = `${url.pathname}${nextSearch ? `?${nextSearch}` : ''}${url.hash}`;
  window.history.replaceState({}, '', cleanUrl);
}
