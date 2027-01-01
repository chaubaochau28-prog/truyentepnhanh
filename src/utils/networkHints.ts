const STUN_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

const IP_CANDIDATE_REGEX =
  /([0-9]{1,3}(?:\.[0-9]{1,3}){3}|[a-fA-F0-9]{1,4}(?::[a-fA-F0-9]{0,4}){2,7})/;

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

function expandIpv6Prefix(rawIp: string): string | null {
  const clean = rawIp.split('%')[0].trim().toLowerCase();
  if (!clean || clean === '::1') return null;

  const halves = clean.split('::');
  if (halves.length > 2) return null;

  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
    const right = halves[1] ? halves[1].split(':').filter(Boolean) : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 0) return null;
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    groups = clean.split(':');
  }

  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) {
    return null;
  }

  const first4 = groups.slice(0, 4).map((g) => g.padStart(4, '0'));
  // Skip link-local fe80::/10
  if (
    first4[0].startsWith('fe8') ||
    first4[0].startsWith('fe9') ||
    first4[0].startsWith('fea') ||
    first4[0].startsWith('feb')
  ) {
    return null;
  }
  return first4.join(':');
}

function toMatchingToken(ip: string): string | null {
  const clean = ip.trim();
  if (!clean || clean === '0.0.0.0' || clean === '127.0.0.1' || clean === '::1') {
    return null;
  }
  if (clean.includes(':')) {
    const prefix = expandIpv6Prefix(clean);
    return prefix ? `v6:${prefix}` : null;
  }
  const parts = clean.split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) {
    return null;
  }
  // Never send private LAN IPs (e.g. 192.168.1.x) over the internet to avoid matching unrelated households
  if (isPrivateIpv4(clean)) {
    return null;
  }
  return `v4:${clean}`;
}

/**
 * Silently gathers public WebRTC STUN srflx network hints so dual-stack devices on the same Wi-Fi
 * (e.g. a phone connecting via IPv6 and a PC connecting via IPv4) can still discover each other.
 * Tokens are hashed on the server with an ephemeral salt and never exposed to other users.
 */
export async function gatherNetworkHints(timeoutMs = 1500): Promise<string[]> {
  if (typeof RTCPeerConnection === 'undefined') return [];

  const tokens = new Set<string>();
  let pc: RTCPeerConnection | null = null;

  try {
    pc = new RTCPeerConnection({ iceServers: STUN_SERVERS });
    pc.createDataChannel('probe');

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };

      const timer = setTimeout(finish, timeoutMs);

      pc!.onicecandidate = (event) => {
        if (!event.candidate) {
          finish();
          return;
        }
        const candStr = event.candidate.candidate || '';
        // Only trust server-reflexive (srflx) public addresses gathered from STUN
        const isSrflx = event.candidate.type === 'srflx' || /\btyp\s+srflx\b/i.test(candStr);
        if (!isSrflx) return;

        const match = candStr.match(IP_CANDIDATE_REGEX);
        if (match && match[1]) {
          const token = toMatchingToken(match[1]);
          if (token) tokens.add(token);
        }
      };

      pc!.onicegatheringstatechange = () => {
        if (pc?.iceGatheringState === 'complete') {
          finish();
        }
      };

      void pc!.createOffer().then((offer) => pc?.setLocalDescription(offer)).catch(finish);
    });
  } catch {
    // Ignore STUN errors; server-side IP detection remains active
  } finally {
    try {
      pc?.close();
    } catch {
      // Ignore
    }
  }

  return Array.from(tokens).slice(0, 8);
}

async function fetchPublicIpToken(url: string, timeoutMs: number): Promise<string | null> {
  if (typeof fetch === 'undefined') return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { ip?: unknown; ipString?: unknown };
    const rawIp = typeof data.ip === 'string' ? data.ip : typeof data.ipString === 'string' ? data.ipString : '';
    if (!rawIp) return null;
    return toMatchingToken(rawIp);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Gathers public IPv4/IPv6 network tokens using WebRTC STUN plus HTTPS ipify/bigdatacloud fallbacks
 * so dual-stack devices (PC on IPv4, phone on IPv6) on the same Wi-Fi always share a key,
 * even when STUN UDP or adblockers interfere with one method.
 */
export async function gatherNetworkHintsWithFallback(timeoutMs = 3200): Promise<string[]> {
  const [stunRes, v4StrictRes, v4Res, v6Res, bdcRes] = await Promise.allSettled([
    gatherNetworkHints(Math.min(timeoutMs, 2000)),
    fetchPublicIpToken('https://api4.ipify.org?format=json', timeoutMs),
    fetchPublicIpToken('https://api.ipify.org?format=json', timeoutMs),
    fetchPublicIpToken('https://api6.ipify.org?format=json', timeoutMs),
    fetchPublicIpToken('https://api.bigdatacloud.net/data/client-ip', timeoutMs),
  ]);

  const v4Tokens = new Set<string>();
  const v6Tokens = new Set<string>();

  const add = (token: string | null | undefined) => {
    if (!token) return;
    if (token.startsWith('v4:')) v4Tokens.add(token);
    else if (token.startsWith('v6:')) v6Tokens.add(token);
  };

  if (stunRes.status === 'fulfilled') {
    for (const t of stunRes.value) add(t);
  }
  if (v4StrictRes.status === 'fulfilled') add(v4StrictRes.value);
  if (v4Res.status === 'fulfilled') add(v4Res.value);
  if (v6Res.status === 'fulfilled') add(v6Res.value);
  if (bdcRes.status === 'fulfilled') add(bdcRes.value);

  // Put IPv4 tokens first so NATed Wi-Fi devices prioritize the shared router IPv4 lobby
  return [...Array.from(v4Tokens).sort(), ...Array.from(v6Tokens).sort()].slice(0, 4);
}

/**
 * Progressive version of gatherNetworkHintsWithFallback:
 * calls onUpdate the instant the VERY FIRST public IPv4/IPv6 token arrives (~150-250ms)
 * instead of blocking 3+ seconds for slower dual-stack endpoints to time out.
 */
export async function gatherNetworkHintsProgressive(
  onUpdate: (tokens: string[]) => void,
  timeoutMs = 2800
): Promise<string[]> {
  const v4Tokens = new Set<string>();
  const v6Tokens = new Set<string>();
  let lastKey = '';

  const emitIfChanged = (extra: string | null | undefined) => {
    if (!extra) return;
    if (extra.startsWith('v4:')) v4Tokens.add(extra);
    else if (extra.startsWith('v6:')) v6Tokens.add(extra);
    else return;
    const sorted = [...Array.from(v4Tokens).sort(), ...Array.from(v6Tokens).sort()].slice(0, 4);
    const key = sorted.join('|');
    if (key && key !== lastKey) {
      lastKey = key;
      onUpdate(sorted);
    }
  };

  await Promise.allSettled([
    fetchPublicIpToken('https://api4.ipify.org?format=json', timeoutMs).then(emitIfChanged),
    fetchPublicIpToken('https://api.ipify.org?format=json', timeoutMs).then(emitIfChanged),
    fetchPublicIpToken('https://api.bigdatacloud.net/data/client-ip', timeoutMs).then(emitIfChanged),
    fetchPublicIpToken('https://api6.ipify.org?format=json', timeoutMs).then(emitIfChanged),
    gatherNetworkHints(Math.min(timeoutMs, 1800)).then((list) => {
      for (const t of list) emitIfChanged(t);
    }),
  ]);

  return [...Array.from(v4Tokens).sort(), ...Array.from(v6Tokens).sort()].slice(0, 4);
}

/**
 * Deterministically hashes a normalized network token using SHA-256 (client-side)
 * so raw IP addresses are never sent to signaling servers or exposed to other devices.
 */
export async function hashNetworkToken(token: string): Promise<string> {
  const salted = `tfnb-lan-v1:${token}`;
  if (typeof crypto !== 'undefined' && crypto.subtle && typeof TextEncoder !== 'undefined') {
    const bytes = new TextEncoder().encode(salted);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const hex = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    return hex.slice(0, 24);
  }

  // Lightweight non-crypto fallback for plain HTTP contexts lacking Web Crypto
  let h1 = 0xdeadbeef ^ salted.length;
  let h2 = 0x41c6ce57 ^ salted.length;
  for (let i = 0; i < salted.length; i += 1) {
    const ch = salted.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`;
}
