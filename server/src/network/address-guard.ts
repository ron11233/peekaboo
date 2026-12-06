// Which addresses the service may connect to. Only public internet addresses, apart from the host
// names in ALLOWED_INTERNAL_HOSTS, which is for tests. Only Node imports, so that the unit test can
// load this file.
//
// Node's own lookup (`dns.lookup`) runs on a small pool of threads, which only two lookups may use at
// once and which cannot be cancelled, and the database and the queue need it too. A name that a page
// or a User chose can take very long. So DNS is asked first, in a way that uses no thread and has a
// time limit. Only a name that DNS gives no address for goes on to `dns.lookup`, which also reads the
// hosts file, and only one at a time.
import dns, { type LookupAddress, type LookupOptions } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { networkInterfaces } from 'node:os';

const SETTING = 'ALLOWED_INTERNAL_HOSTS';
// For the lookup at creation.
const CREATION_LOOKUP_MS = 5_000;
// For asking DNS: a question unanswered after a second is asked again, and all is given up after 3,
// which leaves creation time for `dns.lookup`.
const DNS_OPTIONS = { timeout: 1_000, tries: 2 };
const DNS_MS = 3_000;
// For the wait of a connection for its turn to use `dns.lookup`.
const TURN_MS = 5_000;
// These names always stand for this machine (RFC 6761).
const LOCAL_NAME = /(^|\.)localhost\.?$/i;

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

// `dns.lookup` threw instead of answering: a fault of our own, not of the name.
export class LookupFault extends Error {
  constructor(cause: unknown) {
    super('A name could not be looked up because of a fault', { cause });
    this.name = 'LookupFault';
  }
}

// The addresses that DNS has for a name, IPv4 first. None if it has none, fails or is too slow.
async function askDns(host: string): Promise<LookupAddress[]> {
  const resolver = new dns.promises.Resolver(DNS_OPTIONS);
  const limit = setTimeout(() => resolver.cancel(), DNS_MS);
  const answers = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
  clearTimeout(limit);
  return answers.flatMap((answer, at) =>
    answer.status === 'fulfilled' ? answer.value.map((address) => ({ address, family: at ? 6 : 4 })) : [],
  );
}

// What `dns.lookup` does for the `ADDRCONFIG` hint, which `net.connect` gives: leaves out IPv6 on a
// machine without it, and IPv4 likewise, unless nothing would be left. Otherwise a connection gives
// the first address only a moment before it tries one that it cannot reach.
function reachable(addresses: LookupAddress[]): LookupAddress[] {
  const families = Object.values(networkInterfaces())
    .flatMap((of) => of ?? [])
    .filter(({ internal, address }) => !internal && !address.startsWith('fe80:'))
    .map(({ family }): number => (family === 'IPv6' ? 6 : 4));
  const kept = addresses.filter(({ family }) => families.includes(family));
  return kept.length ? kept : addresses;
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

  // The `dns.lookup` calls still to be started, one at a time, so that the other thread stays free.
  const waiting = new Set<() => void>();
  let looking = false;

  function lookUpNext() {
    const [start] = waiting;
    if (looking || !start) return;
    waiting.delete(start);
    looking = true;
    start();
  }

  const done = () => {
    looking = false;
    lookUpNext();
  };

  // `dns.lookup` in its turn. One that has not started when `giveUp` aborts never does; without one,
  // a connection waits for its turn for a limited time.
  function systemLookup(host: string, options: LookupOptions, signal?: AbortSignal): Promise<LookupAddress[]> {
    const giveUp = signal ?? AbortSignal.timeout(TURN_MS);
    return new Promise((resolve, reject) => {
      const drop = () => {
        if (waiting.delete(start)) reject(giveUp.reason);
      };
      const start = () => {
        giveUp.removeEventListener('abort', drop);
        try {
          dns.lookup(host, { ...options, all: true }, (error, addresses) => {
            done();
            if (error) reject(error);
            else resolve(addresses);
          });
        } catch (error) {
          reject(new LookupFault(error));
          done();
        }
      };
      if (giveUp.aborted) return reject(giveUp.reason);
      giveUp.addEventListener('abort', drop);
      waiting.add(start);
      lookUpNext();
    });
  }

  // The addresses of a name, all of them checked. One non-public address among them refuses the name.
  async function checkedAddresses(host: string, options: LookupOptions, giveUp?: AbortSignal) {
    const exempt = isExempt(host);
    if (!exempt && LOCAL_NAME.test(host)) throw new AddressNotAllowedError(host);
    let addresses = await askDns(host);
    if (!addresses.length) addresses = await systemLookup(host, options, giveUp);
    if (!exempt && !addresses.every(({ address }) => isPublicAddress(address))) throw new AddressNotAllowedError(host);
    return addresses;
  }

  // The `lookup` option of a connection: it connects only to the addresses checked here.
  const lookup: LookupFunction = (host, options, callback) => {
    checkedAddresses(host, options).then(
      (checked) => {
        // Only after the check, which is of every address.
        const addresses = (options.hints ?? 0) & dns.ADDRCONFIG ? reachable(checked) : checked;
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      },
      (error) => callback(error, []),
    );
  };

  // A name that is not looked up in time is accepted: the first Check checks it again.
  async function refusesAtCreation(host: string): Promise<boolean> {
    const name = withoutBrackets(host);
    if (isIP(name)) return !isExempt(name) && !isPublicAddress(name);
    return new Promise((resolve) => {
      const giveUp = new AbortController();
      const timer = setTimeout(() => {
        giveUp.abort();
        resolve(false);
      }, CREATION_LOOKUP_MS);
      checkedAddresses(name, {}, giveUp.signal)
        .then(
          () => resolve(false),
          (error) => resolve(error instanceof AddressNotAllowedError),
        )
        .finally(() => clearTimeout(timer));
    });
  }

  return { checkWritten, lookup, refusesAtCreation };
}

export type AddressGuard = ReturnType<typeof createAddressGuard>;
