import { lookup, type LookupOptions } from 'node:dns';
import type { LookupFunction } from 'node:net';
import { Agent, fetch } from 'undici';
import { isPrivateIp } from './url-safety.js';

/**
 * DNS lookup used by the socket itself. `checkUrlIsSafe` resolves the hostname
 * before the request, but the connection would resolve it again, and a hostile
 * DNS server can answer with a private address the second time (DNS rebinding).
 * Validating here means the address checked is the address connected to.
 */
export const safeLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...(options as LookupOptions), all: true }, (err, addresses) => {
    if (err) return callback(err, '', 0);
    if (addresses.length === 0 || addresses.some((a) => isPrivateIp(a.address))) {
      return callback(
        new Error('Target resolves to a private or reserved IP address'),
        '',
        0,
      );
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

const dispatcher = new Agent({ connect: { lookup: safeLookup } });

export interface SafeResponse {
  status: number;
  location: string | null;
}

/** GET that never follows redirects and never connects to a private address. */
export async function safeFetch(
  url: string,
  signal: AbortSignal,
): Promise<SafeResponse> {
  const response = await fetch(url, {
    redirect: 'manual',
    signal,
    headers: { 'user-agent': 'uptime-monitor/1.0' },
    dispatcher,
  });
  // Only the status matters: discard the body so the connection is released.
  await response.body?.cancel().catch(() => {});
  return { status: response.status, location: response.headers.get('location') };
}
