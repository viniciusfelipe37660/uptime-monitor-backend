import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

const blockedRanges = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local / cloud metadata
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 3], // multicast + reserved
] as const) {
  blockedRanges.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['64:ff9b::', 96], // NAT64 (can embed a private IPv4)
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
] as const) {
  blockedRanges.addSubnet(network, prefix, 'ipv6');
}

/**
 * Blocks requests to loopback, private, link-local (incl. cloud metadata
 * 169.254.169.254) and other non-public ranges. Required because monitor
 * URLs are user-supplied and fetched server-side by the worker — without
 * this, the app is a trivial SSRF vector into internal infrastructure.
 */
export function isPrivateIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 0) return true; // unparseable -> treat as unsafe
  // BlockList also matches IPv4-mapped IPv6 (::ffff:127.0.0.1) against IPv4 rules
  return blockedRanges.check(ip, version === 4 ? 'ipv4' : 'ipv6');
}

export interface UrlSafetyResult {
  safe: boolean;
  reason?: string;
  resolvedIp?: string;
}

export async function checkUrlIsSafe(rawUrl: string): Promise<UrlSafetyResult> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { safe: false, reason: 'Invalid URL' };
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    return { safe: false, reason: 'Only http/https URLs are allowed' };
  }

  if (parsed.username || parsed.password) {
    return { safe: false, reason: 'URLs with credentials are not allowed' };
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, ''); // [::1] -> ::1
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    return { safe: false, reason: 'Localhost targets are not allowed' };
  }

  try {
    const addresses = await lookup(hostname, { all: true });
    const blocked = addresses.find((a) => isPrivateIp(a.address));
    if (blocked) {
      return {
        safe: false,
        reason: 'Target resolves to a private or reserved IP address',
        resolvedIp: blocked.address,
      };
    }
    return { safe: true, resolvedIp: addresses[0]?.address };
  } catch {
    return { safe: false, reason: 'Could not resolve hostname' };
  }
}
