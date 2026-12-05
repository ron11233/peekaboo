// Which addresses the service may connect to. Only public internet addresses, apart from the host
// names in ALLOWED_INTERNAL_HOSTS, which is for tests. Only Node imports, so that the unit test can
// load this file.
import dns from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';

const SETTING = 'ALLOWED_INTERNAL_HOSTS';
// For the lookup at creation.
const CREATION_LOOKUP_MS = 5_000;

const list = (family: 'ipv4' | 'ipv6', ...subnets: string[]) => {
  const blocks = new BlockList();
  for (const subnet of subnets) {
    const [address, prefix] = subnet.split('/');
    blocks.addSubnet(address, Number(prefix), family);
  }
  return blocks;
};

const NON_PUBLIC_V4 = list(
  'ipv4',
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24',
  '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24',
  '224.0.0.0/4', '240.0.0.0/4',
);
// For IPv6 it is the other way round: only global unicast, apart from these parts of it. That also
// refuses an IPv4 address written in IPv6 form.
const GLOBAL_V6 = list('ipv6', '2000::/3');
const NON_PUBLIC_V6 = list('ipv6', '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20');

export function isPublicAddress(ip: string): boolean {
  if (isIP(ip) === 4) return !NON_PUBLIC_V4.check(ip, 'ipv4');
  return isIP(ip) === 6 && GLOBAL_V6.check(ip, 'ipv6') && !NON_PUBLIC_V6.check(ip, 'ipv6');
}

export class AddressNotAllowedError extends Error {
  constructor(host: string) {
    super(`${host} is at an address that is not allowed`);
    this.name = 'AddressNotAllowedError';
  }
}

export function readAllowedInternalHosts(env: NodeJS.ProcessEnv): Set<string> {
  const value = env[SETTING];
  if (value === undefined) return new Set();
  if (env.NODE_ENV === 'production') {
    throw new Error(`Setting ${SETTING} is not allowed when NODE_ENV is "production"`);
  }
  return new Set(value.split(',').map((name) => name.trim().toLowerCase()).filter(Boolean));
}

// A URL writes an IPv6 address in brackets, the network functions without.
export const withoutBrackets = (host: string) => host.replace(/^\[(.*)\]$/, '$1');

// `allowed` holds the exempt host names, in lower case. Host names come as a URL parser gives them,
// so a written IP address is in its usual spelling.
export function createAddressGuard(allowed: Set<string>) {
  const isExempt = (host: string) => allowed.has(host.toLowerCase());

  // A connection to a written address does no lookup, so it needs this check of its own.
  function checkWritten(host: string): void {
    const address = withoutBrackets(host);
    if (isIP(address) && !isExempt(address) && !isPublicAddress(address)) throw new AddressNotAllowedError(host);
  }

  // The `lookup` option of a connection: it connects only to the addresses checked here. One
  // non-public address among them refuses the name.
  const lookup: LookupFunction = (host, options, callback) => {
    dns.lookup(host, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, []);
      if (!isExempt(host) && !addresses.every(({ address }) => isPublicAddress(address))) {
        return callback(new AddressNotAllowedError(host), []);
      }
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    });
  };

  // A name that cannot be looked up in time is accepted: the first Check then finds it unreachable.
  async function refusesAtCreation(host: string): Promise<boolean> {
    const name = withoutBrackets(host);
    if (isIP(name)) return !isExempt(name) && !isPublicAddress(name);
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, CREATION_LOOKUP_MS, false);
      lookup(name, { all: true }, (error) => {
        clearTimeout(timer);
        resolve(error instanceof AddressNotAllowedError);
      });
    });
  }

  return { checkWritten, lookup, refusesAtCreation };
}

export type AddressGuard = ReturnType<typeof createAddressGuard>;
