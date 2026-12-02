import { BadRequestException } from '@nestjs/common';
import { isIP } from 'node:net';

/**
 * Where a tenant is allowed to point an outbound call.
 *
 * A flow's API step takes a URL typed by whoever builds the flow, and the call is made by
 * our server — so without this, anyone who can edit a flow can make the server fetch
 * things only the server can reach. `http://169.254.169.254/` is the cloud metadata
 * service and hands out instance credentials; `http://127.0.0.1:4000/` is this API with
 * whatever the loopback is trusted for; a private range is the rest of the network.
 *
 * This blocks the literal forms of all three. It does not resolve DNS, so a hostname that
 * resolves to a private address still gets through — closing that properly needs the
 * lookup pinned to the socket, which is worth doing and is not what this is. The common
 * case, and every accidental one, is a literal address or `localhost`.
 */

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
]);

function isPrivateAddress(host: string): boolean {
  if (isIP(host) === 6) {
    const v6 = host.replace(/^\[|\]$/g, '').toLowerCase();
    // Loopback, link-local and unique-local.
    return v6 === '::1' || v6 === '::' || v6.startsWith('fe80:') || v6.startsWith('fc') || v6.startsWith('fd');
  }
  if (isIP(host) !== 4) return false;

  const [a, b] = host.split('.').map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||          // link-local, incl. cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    a >= 224                              // multicast and reserved
  );
}

/** Throws unless `raw` is an http(s) URL pointing somewhere a tenant may reach. */
export function assertOutboundUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new BadRequestException('That is not a valid URL.');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BadRequestException('Only http:// and https:// addresses can be called.');
  }

  const host = url.hostname.toLowerCase();
  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith('.localhost') || host.endsWith('.internal')) {
    throw new BadRequestException('That address is on this server, so it cannot be called from a flow.');
  }
  if (isPrivateAddress(host)) {
    throw new BadRequestException('That address is on a private network, so it cannot be called from a flow.');
  }

  return url;
}
