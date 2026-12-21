import { lookup as nodeLookup } from 'node:dns/promises';
import ipaddr from 'ipaddr.js';

export type ResolvedAddress = {
  address: string;
  family: 4 | 6;
};

export type DnsLookup = (hostname: string) => Promise<ResolvedAddress[]>;

export type ResolvedPublicUrl = {
  url: URL;
  addresses: ResolvedAddress[];
};

export class WebNetworkError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WebNetworkError';
  }
}

/** The host is, or resolves to, an address that is not public unicast. */
export class NonPublicAddressError extends WebNetworkError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'NonPublicAddressError';
  }
}

const defaultLookup: DnsLookup = async (hostname) => {
  const addresses = await nodeLookup(hostname, { all: true, verbatim: true });
  return addresses.map(({ address, family }) => ({ address, family: family as 4 | 6 }));
};

function unbracket(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

export function isPublicAddress(input: string): boolean {
  try {
    const address = ipaddr.process(input);
    return address.range() === 'unicast';
  } catch {
    return false;
  }
}

function normalizeAddress(address: ResolvedAddress): ResolvedAddress {
  const parsed = ipaddr.process(address.address);
  return {
    address: parsed.toString(),
    family: parsed.kind() === 'ipv4' ? 4 : 6,
  };
}

/**
 * Validate a `web_fetch` URL without any DNS lookup. Returns the parsed URL and
 * its lowercased, unbracketed hostname.
 */
export function parsePublicUrl(input: string): { url: URL; hostname: string } {
  if (input.length > 4_096)
    throw new WebNetworkError('web_fetch URL must not exceed 4096 characters');
  let url: URL;
  try {
    url = new URL(input);
  } catch (error) {
    throw new WebNetworkError('web_fetch requires a valid absolute URL', { cause: error });
  }

  if (url.href.length > 4_096)
    throw new WebNetworkError('web_fetch URL must not exceed 4096 characters');
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebNetworkError('web_fetch supports only public HTTP(S) URLs');
  }
  if (url.username || url.password) {
    throw new WebNetworkError('web_fetch does not allow credentials in URLs');
  }
  if (url.port) {
    throw new WebNetworkError('web_fetch allows only standard HTTP(S) ports');
  }

  const hostname = unbracket(url.hostname).toLowerCase();
  const policyHostname = hostname.replace(/\.+$/u, '');
  if (!policyHostname || policyHostname === 'localhost' || policyHostname.endsWith('.localhost')) {
    throw new WebNetworkError('web_fetch requires a public Internet host');
  }
  return { url, hostname };
}

export async function resolvePublicUrl(
  input: string,
  lookup: DnsLookup = defaultLookup,
): Promise<ResolvedPublicUrl> {
  const { url, hostname } = parsePublicUrl(input);

  let addresses: ResolvedAddress[];
  if (ipaddr.isValid(hostname)) {
    const parsed = ipaddr.process(hostname);
    addresses = [{ address: parsed.toString(), family: parsed.kind() === 'ipv4' ? 4 : 6 }];
  } else {
    try {
      addresses = (await lookup(hostname)).map(normalizeAddress);
    } catch (error) {
      throw new WebNetworkError(`Unable to resolve public host ${url.hostname}`, { cause: error });
    }
  }

  if (addresses.length === 0)
    throw new WebNetworkError(`Unable to resolve public host ${url.hostname}`);
  if (addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new NonPublicAddressError(`Host ${url.hostname} resolved to a non-public address`);
  }

  const unique = new Map(
    addresses.map((address) => [`${address.family}:${address.address}`, address]),
  );
  return { url, addresses: [...unique.values()] };
}
