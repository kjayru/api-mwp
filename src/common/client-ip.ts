import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';

/** Key shared by every request whose IP is missing or not a valid address. */
export const UNKNOWN_IP = 'unknown';

/** The 8 sixteen-bit groups of a valid IPv6 address (embedded IPv4 included). */
function ipv6Groups(address: string): number[] {
  let text = address;
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted[2].split('.').map(Number);
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const fill =
    tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array<string>(fill).fill('0'), ...right].map((group) =>
    parseInt(group, 16),
  );
}

/**
 * Canonical form of a client IP for per-IP limits: IPv4 as is; IPv4-mapped
 * IPv6 (::ffff:a.b.c.d) as its IPv4; any other IPv6 as its /64 prefix
 * ("2001:db8:0:1::/64"), so rotating the interface part never changes the key;
 * anything else (missing, malformed) as "unknown".
 */
export function normalizeClientIp(ip: string | null | undefined): string {
  if (typeof ip !== 'string') return UNKNOWN_IP;
  const address = ip.trim().replace(/%.*$/, '');
  const family = isIP(address);
  if (family === 4) return address;
  if (family !== 6) return UNKNOWN_IP;
  const groups = ipv6Groups(address);
  if (groups.length !== 8) return UNKNOWN_IP;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`;
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(':')}::/64`;
}

/** Tracker of the per-IP throttlers: `ip:<normalised client IP>`. */
export function ipTracker(req: Record<string, any>): string {
  return `ip:${normalizeClientIp(req.ip ?? req.socket?.remoteAddress)}`;
}

/**
 * HMAC-SHA256 of an IP (never the IP itself), 32 hex characters. Same function
 * as Conversation.ipHash; callers pass the normalised IP for counters.
 */
export function hashIp(secret: string, ip: string): string {
  return createHmac('sha256', secret)
    .update(`ip:${ip}`)
    .digest('hex')
    .slice(0, 32);
}
