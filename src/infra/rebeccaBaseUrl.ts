/**
 * Validate and normalize the Rebecca API base URL with strict SSRF protection.
 *
 * Rebecca endpoints are built by appending fixed API paths to this value, so
 * accepting a dashboard path, query string, fragment, embedded credentials, or
 * internal/loopback/metadata hosts would make the connection ambiguous or unsafe.
 * Keep this as the single source of truth for both runtime config and admin input.
 */
import net from 'node:net';

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC1918 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / shared
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918 / Docker bridge
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918 private
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function isBlockedIpv6(rawHost: string): boolean {
  const ip = rawHost.replace(/^\[|\]$/gu, '').toLowerCase();
  if (ip === '::' || ip === '::1' || ip === '0:0:0:0:0:0:0:1' || ip === '0:0:0:0:0:0:0:0') {
    return true;
  }
  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice(7);
    if (net.isIPv4(tail)) return isBlockedIpv4(tail);
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(tail);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16);
      const lo = Number.parseInt(hexMatch[2]!, 16);
      const mapped = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedIpv4(mapped);
    }
    return true;
  }
  // ULA fc00::/7 (fc.. / fd..), link-local fe80::/10 (fe8..feb), multicast ff00::/8
  if (/^(?:fc|fd|fe[89ab]|ff)/u.test(ip)) {
    return true;
  }
  return false;
}

export function isBlockedSsrfHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.+$/u, '');
  if (!normalized) return true;

  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal') ||
    normalized === 'metadata.google.internal'
  ) {
    return true;
  }

  const unbracketed = normalized.replace(/^\[|\]$/gu, '');
  const ipVersion = net.isIP(unbracketed);
  if (ipVersion === 4) {
    return isBlockedIpv4(unbracketed);
  }
  if (ipVersion === 6) {
    return isBlockedIpv6(unbracketed);
  }
  return false;
}

export function validateRebeccaBaseUrl(value: string): string {
  const parsed = new URL(value);
  if (parsed.protocol !== 'https:') {
    throw new Error('REBECCA_API_URL must use HTTPS');
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error('REBECCA_API_URL must be a clean HTTPS origin URL');
  }
  if (isBlockedSsrfHost(parsed.hostname)) {
    throw new Error('REBECCA_API_URL must target a public HTTPS host');
  }
  return parsed.origin;
}
