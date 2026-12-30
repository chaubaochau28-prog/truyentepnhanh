const STUN_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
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
