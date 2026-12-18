/**
 * Validate and normalize the Rebecca API base URL with strict SSRF protection,
 * shared DNS-resolution checking, and bounded HTTP response readers.
 *
 * Rebecca endpoints are built by appending fixed API paths to this value, so
 * accepting a dashboard path, query string, fragment, embedded credentials, or
 * internal/loopback/metadata hosts would make the connection ambiguous or unsafe.
 * Keep this as the single source of truth for both runtime config and admin input.
 */
import dns from 'node:dns/promises';
import net from 'node:net';

const NATIVE_FETCH = globalThis.fetch;

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

export class ResponseTooLargeError extends Error {
  constructor(
    public readonly maxBytes: number,
    message = `Response body exceeded limit of ${maxBytes} bytes`
  ) {
    super(message);
    this.name = 'ResponseTooLargeError';
  }
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC1918 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / shared
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918 / Docker bridge
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1 documentation
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918 private
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2 documentation
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3 documentation
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function parseIpv6ToBigInt(rawHost: string): bigint | null {
  const ip = rawHost.replace(/^\[|\]$/gu, '').toLowerCase();
  if (!ip || ip.includes('%')) return null;

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (segmentStr: string): number[] | null => {
    if (!segmentStr) return [];
    const tokens = segmentStr.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.includes('.')) {
        // Dotted-quad IPv4 suffix is only valid as the final token.
        if (i !== tokens.length - 1 || !net.isIPv4(token)) return null;
        const octets = token.split('.').map((p) => Number(p));
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          return null;
        }
        out.push(((octets[0]! << 8) | octets[1]!) >>> 0);
        out.push(((octets[2]! << 8) | octets[3]!) >>> 0);
      } else {
        if (!/^[0-9a-f]{1,4}$/u.test(token)) return null;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  let groups: number[];
  if (doubleColonParts.length === 2) {
    const left = parseSegmentList(doubleColonParts[0]!);
    const right = parseSegmentList(doubleColonParts[1]!);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const all = parseSegmentList(doubleColonParts[0]!);
    if (!all || all.length !== 8) return null;
    groups = all;
  }

  let value = 0n;
  for (const group of groups) {
    value = (value << 16n) | BigInt(group);
  }
  return value;
}

function inIpv6Prefix(value: bigint, prefix: bigint, prefixLength: number): boolean {
  const shift = BigInt(128 - prefixLength);
  return value >> shift === prefix >> shift;
}

const IPV6_GLOBAL_UNICAST_PREFIX = 0x2000_0000_0000_0000_0000_0000_0000_0000n; // 2000::/3
const IPV6_TEREDO_PREFIX = 0x2001_0000_0000_0000_0000_0000_0000_0000n; // 2001::/32
const IPV6_BENCHMARK_PREFIX = 0x2001_0002_0000_0000_0000_0000_0000_0000n; // 2001:2::/48
const IPV6_ORCHID_PREFIX = 0x2001_0010_0000_0000_0000_0000_0000_0000n; // 2001:10::/28
const IPV6_ORCHIDV2_PREFIX = 0x2001_0020_0000_0000_0000_0000_0000_0000n; // 2001:20::/28
const IPV6_DOC_PREFIX = 0x2001_0db8_0000_0000_0000_0000_0000_0000n; // 2001:db8::/32
const IPV6_6TO4_PREFIX = 0x2002_0000_0000_0000_0000_0000_0000_0000n; // 2002::/16
const IPV6_DOC_RFC9637_PREFIX = 0x3fff_0000_0000_0000_0000_0000_0000_0000n; // 3fff::/20
const IPV6_DISCARD_PREFIX = 0x0100_0000_0000_0000_0000_0000_0000_0000n; // 100::/64
const IPV6_NAT64_WELL_KNOWN_PREFIX = 0x0064_ff9b_0000_0000_0000_0000_0000_0000n; // 64:ff9b::/96
const IPV6_NAT64_LOCAL_PREFIX = 0x0064_ff9b_0001_0000_0000_0000_0000_0000n; // 64:ff9b:1::/48
const IPV6_IPV4_MAPPED_PREFIX = 0x0000_0000_0000_0000_0000_ffff_0000_0000n; // ::ffff:0:0/96
const IPV6_ULA_PREFIX = 0xfc00_0000_0000_0000_0000_0000_0000_0000n; // fc00::/7
const IPV6_LINK_LOCAL_PREFIX = 0xfe80_0000_0000_0000_0000_0000_0000_0000n; // fe80::/10
const IPV6_SITE_LOCAL_PREFIX = 0xfec0_0000_0000_0000_0000_0000_0000_0000n; // fec0::/10
const IPV6_MULTICAST_PREFIX = 0xff00_0000_0000_0000_0000_0000_0000_0000n; // ff00::/8

function isBlockedIpv6(rawHost: string): boolean {
  const val = parseIpv6ToBigInt(rawHost);
  if (val === null) return true;

  // Explicit non-global & transition/tunneling/embedded-IPv4 blocks
  if (val === 0n || val === 1n) return true; // ::/128, ::1/128
  if (inIpv6Prefix(val, 0n, 96)) return true; // ::/96 IPv4-compatible
  if (inIpv6Prefix(val, IPV6_IPV4_MAPPED_PREFIX, 96)) return true; // ::ffff:0:0/96 IPv4-mapped
  if (inIpv6Prefix(val, IPV6_NAT64_WELL_KNOWN_PREFIX, 96)) return true; // 64:ff9b::/96
  if (inIpv6Prefix(val, IPV6_NAT64_LOCAL_PREFIX, 48)) return true; // 64:ff9b:1::/48
  if (inIpv6Prefix(val, IPV6_DISCARD_PREFIX, 64)) return true; // 100::/64
  if (inIpv6Prefix(val, IPV6_ULA_PREFIX, 7)) return true; // fc00::/7
  if (inIpv6Prefix(val, IPV6_LINK_LOCAL_PREFIX, 10)) return true; // fe80::/10
  if (inIpv6Prefix(val, IPV6_SITE_LOCAL_PREFIX, 10)) return true; // fec0::/10
  if (inIpv6Prefix(val, IPV6_MULTICAST_PREFIX, 8)) return true; // ff00::/8

  // Require IANA global unicast (2000::/3) and block special/tunneling sub-ranges inside it.
  if (!inIpv6Prefix(val, IPV6_GLOBAL_UNICAST_PREFIX, 3)) return true;
  if (inIpv6Prefix(val, IPV6_TEREDO_PREFIX, 32)) return true; // 2001::/32
  if (inIpv6Prefix(val, IPV6_BENCHMARK_PREFIX, 48)) return true; // 2001:2::/48
  if (inIpv6Prefix(val, IPV6_ORCHID_PREFIX, 28)) return true; // 2001:10::/28
  if (inIpv6Prefix(val, IPV6_ORCHIDV2_PREFIX, 28)) return true; // 2001:20::/28
  if (inIpv6Prefix(val, IPV6_DOC_PREFIX, 32)) return true; // 2001:db8::/32
  if (inIpv6Prefix(val, IPV6_6TO4_PREFIX, 16)) return true; // 2002::/16
  if (inIpv6Prefix(val, IPV6_DOC_RFC9637_PREFIX, 20)) return true; // 3fff::/20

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

  // Reject single-label hostnames (e.g. Docker/Kubernetes service names like "redis", "db")
  if (!unbracketed.includes('.')) {
    return true;
  }
  // Reject non-IP dotted numeric-TLD forms (e.g. shorthand IPv4 like "127.1")
  const tld = unbracketed.split('.').at(-1) ?? '';
  if (/^\d+$/u.test(tld)) {
    return true;
  }

  return false;
}

export interface RebeccaBaseUrlValidationOptions {
  /**
   * Explicitly permit loopback (`127.0.0.1`, `localhost`, `[::1]`) over HTTP or
   * HTTPS for same-host environment-bootstrapped Rebecca deployments
   * (`ALLOW_LOCAL_REBECCA_API=true`). Never enable for untrusted admin/user input.
   */
  allowLocalLoopback?: boolean;
}

/**
 * Returns true ONLY for strict local loopback hostnames (`127.0.0.1`,
 * `localhost`, `::1`). RFC1918, link-local, metadata, and other loopback range
 * variants remain rejected.
 */
export function isLocalLoopbackHost(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, '')
    .replace(/\.+$/u, '');
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

/**
 * Resolve a hostname via system DNS and reject if any returned IP address falls
 * inside a blocked SSRF range (loopback, private, link-local, metadata, etc.).
 */
export async function assertPublicDnsResolution(
  hostname: string,
  options?: RebeccaBaseUrlValidationOptions
): Promise<void> {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, '')
    .replace(/\.+$/u, '');
  if (options?.allowLocalLoopback === true && isLocalLoopbackHost(normalized)) {
    return;
  }
  if (!normalized || isBlockedSsrfHost(normalized)) {
    throw new SsrfBlockedError(`Blocked SSRF target host: ${hostname}`);
  }
  if (net.isIP(normalized) !== 0) {
    return;
  }

  const records = await dns.lookup(normalized, { all: true, verbatim: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw new SsrfBlockedError(`DNS resolution returned no addresses for host: ${hostname}`);
  }
  for (const record of records) {
    if (isBlockedSsrfHost(record.address)) {
      throw new SsrfBlockedError(`Blocked SSRF target IP resolved for host: ${hostname}`);
    }
  }
}

/**
 * Run synchronous SSRF host validation always, and async DNS resolution validation
 * whenever live network `fetch` is active (or `dns.lookup` is explicitly mocked in tests).
 */
export async function assertPublicDnsResolutionIfLive(
  hostname: string,
  options?: RebeccaBaseUrlValidationOptions
): Promise<void> {
  if (options?.allowLocalLoopback === true && isLocalLoopbackHost(hostname)) {
    return;
  }
  if (isBlockedSsrfHost(hostname)) {
    throw new SsrfBlockedError(`Blocked SSRF target host: ${hostname}`);
  }
  const dnsLookupMocked = Boolean((dns.lookup as { mock?: unknown }).mock);
  if (globalThis.fetch === NATIVE_FETCH || dnsLookupMocked) {
    await assertPublicDnsResolution(hostname, options);
  }
}

/**
 * Stream-read a Fetch Response body into a Buffer while enforcing a strict upper
 * byte bound even for chunked responses without a trustworthy Content-Length header.
 */
export async function readResponseBufferWithLimit(
  res: Response,
  maxBytes: number
): Promise<Buffer> {
  const contentLengthHeader = res.headers?.get?.('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel?.().catch(() => {});
      throw new ResponseTooLargeError(maxBytes);
    }
  }

  const body = res.body as
    | {
        getReader?: () => ReadableStreamDefaultReader<Uint8Array>;
        cancel?: () => Promise<void>;
      }
    | null
    | undefined;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new ResponseTooLargeError(maxBytes);
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock?.();
    }
    return Buffer.concat(chunks, total);
  }

  if (typeof res.arrayBuffer === 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new ResponseTooLargeError(maxBytes);
    }
    return buf;
  }

  if (typeof res.text === 'function') {
    const text = await res.text();
    const buf = Buffer.from(text, 'utf8');
    if (buf.byteLength > maxBytes) {
      throw new ResponseTooLargeError(maxBytes);
    }
    return buf;
  }

  return Buffer.alloc(0);
}

/**
 * Stream-read a Fetch Response body into a UTF-8 string with a strict byte ceiling.
 */
export async function readResponseTextWithLimit(res: Response, maxBytes: number): Promise<string> {
  const buf = await readResponseBufferWithLimit(res, maxBytes);
  return buf.toString('utf8');
}

export function validateRebeccaBaseUrl(
  value: string,
  options?: RebeccaBaseUrlValidationOptions
): string {
  const parsed = new URL(value);
  const allowLocalLoopback =
    options?.allowLocalLoopback === true && isLocalLoopbackHost(parsed.hostname);

  if (allowLocalLoopback) {
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('REBECCA_API_URL must use HTTP or HTTPS for local loopback');
    }
  } else if (parsed.protocol !== 'https:') {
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
  if (!allowLocalLoopback && isBlockedSsrfHost(parsed.hostname)) {
    throw new Error('REBECCA_API_URL must target a public HTTPS host');
  }
  return parsed.origin;
}
