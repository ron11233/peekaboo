// The address rule (ticket #21), as unit tests of the one module that decides it. Nothing is started.
// The end-to-end tests are in tests/47-internal-addresses.test.mjs.
//
// What the tests expect of server/src/network/address-guard.ts:
//   isPublicAddress(ip)            whether the written IP is a public internet address
//   readAllowedInternalHosts(env)  the Set of exempt host names, in lower case
//   createAddressGuard(allowed)    { checkWritten(host), lookup, refusesAtCreation(host) }, where
//                                  `lookup` is the `lookup` option of `net.connect`
//   AddressNotAllowedError
//
// R1  only public internet addresses are allowed, IPv4 and IPv6
// R2  a written IP and a name with any non-public address are refused
// R3  a name that cannot be looked up, or not within 5 seconds, is accepted at creation
// R10 the lookup that a connection uses returns only checked addresses
// R14 ALLOWED_INTERNAL_HOSTS exempts exact host names, ignoring case
// R15 unset by default, and refused when NODE_ENV is production
import assert from 'node:assert/strict';
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { test } from 'node:test';

const load = () => import('../server/src/network/address-guard.ts');

// Names the tests invent, with what a lookup of each gives. Both forms of the lookup are replaced.
const NAMES = {
  'public.test': ['93.184.216.34', '2606:4700:4700::1111'],
  'private.test': ['10.1.2.3'],
  'mixed.test': ['93.184.216.34', '127.0.0.1'],
  'mixed6.test': ['93.184.216.34', 'fd00::1'],
  'fake-shop': ['172.20.0.5'],
};
const addressesOf = (host) => NAMES[host.toLowerCase()].map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));

async function withLookup(body, { hang = false } = {}) {
  const { lookup } = dns;
  const promised = dns.promises.lookup;
  const unknown = (host) => Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
  dns.lookup = (host, options, callback) => {
    const done = callback ?? options;
    if (hang) return;
    if (!NAMES[host.toLowerCase()]) return void process.nextTick(done, unknown(host));
    const found = addressesOf(host);
    process.nextTick(() => (options.all ? done(null, found) : done(null, found[0].address, found[0].family)));
  };
  dns.promises.lookup = async (host, options = {}) => {
    if (hang) return new Promise(() => {});
    if (!NAMES[host.toLowerCase()]) throw unknown(host);
    const found = addressesOf(host);
    return options.all ? found : found[0];
  };
  syncBuiltinESMExports();
  try {
    return await body();
  } finally {
    dns.lookup = lookup;
    dns.promises.lookup = promised;
    syncBuiltinESMExports();
  }
}

const REFUSED = [
  // The first and the last address of each IPv4 range.
  '0.0.0.0', '0.255.255.255', '10.0.0.0', '10.255.255.255', '100.64.0.0', '100.127.255.255', '127.0.0.0',
  '127.0.0.1', '127.255.255.255', '169.254.0.0', '169.254.169.254', '169.254.255.255', '172.16.0.0',
  '172.31.255.255', '192.0.0.0', '192.0.0.255', '192.0.2.0', '192.0.2.255', '192.88.99.0', '192.88.99.255',
  '192.168.0.0', '192.168.255.255', '198.18.0.0', '198.19.255.255', '198.51.100.0', '198.51.100.255',
  '203.0.113.0', '203.0.113.255', '224.0.0.0', '239.255.255.255', '240.0.0.0', '255.255.255.255',
  // IPv6 outside 2000::/3, including IPv4 written in IPv6 form, even a public one.
  '::', '::1', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1',
  '::ffff:8.8.8.8', '::ffff:808:808', '::8.8.8.8', '64:ff9b::808:808', '100::1', '1fff:ffff::1', '4000::1',
  // The ranges taken out of 2000::/3.
  '2001::', '2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff', '2001:db8::', '2001:db8:ffff:ffff:ffff:ffff:ffff:ffff',
  '2002::', '2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff', '3fff::', '3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff',
];

const PUBLIC = [
  // The neighbours of the ranges.
  '1.0.0.0', '8.8.8.8', '9.255.255.255', '11.0.0.0', '11.22.33.10', '100.63.255.255', '100.128.0.0',
  '126.255.255.255', '128.0.0.0', '169.253.255.255', '169.255.0.0', '172.15.255.255', '172.32.0.0',
  '191.255.255.255', '192.0.1.0', '192.0.3.0', '192.88.98.255', '192.88.100.0', '192.167.255.255',
  '192.169.0.0', '198.17.255.255', '198.20.0.0', '198.51.99.255', '198.51.101.0', '203.0.112.255',
  '203.0.114.0', '223.255.255.255',
  '2000::', '2001:200::', '2001:db7:ffff::1', '2001:db9::', '2003::', '2606:4700:4700::1111', '3ffe::1',
  '3fff:1000::',
];

test('[R1] every non-public IPv4 and IPv6 range is refused', async () => {
  const { isPublicAddress } = await load();
  assert.deepEqual(REFUSED.filter((address) => isPublicAddress(address)), []);
});

test('[R1] public addresses next to those ranges are allowed', async () => {
  const { isPublicAddress } = await load();
  assert.deepEqual(PUBLIC.filter((address) => !isPublicAddress(address)), []);
});

test('[R2][R10] a written address that is not public is refused, with or without brackets; a public one and a name pass', async () => {
  const { createAddressGuard, AddressNotAllowedError } = await load();
  const guard = createAddressGuard(new Set());
  for (const host of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '[::1]', '[fe80::1]', '[::ffff:808:808]', '::1']) {
    assert.throws(() => guard.checkWritten(host), AddressNotAllowedError, host);
  }
  for (const host of ['8.8.8.8', '[2606:4700:4700::1111]', 'private.test']) {
    assert.doesNotThrow(() => guard.checkWritten(host), host);
  }
});

const lookedUp = (guard, host, options) =>
  new Promise((resolve) => guard.lookup(host, options, (error, address, family) => resolve({ error, address, family })));

test('[R2][R10] the lookup of a connection gives the addresses that were checked, and refuses a name with any non-public one', async () => {
  const { createAddressGuard, AddressNotAllowedError } = await load();
  const guard = createAddressGuard(new Set());
  await withLookup(async () => {
    const all = await lookedUp(guard, 'public.test', { all: true });
    assert.equal(all.error, null);
    assert.deepEqual(all.address, addressesOf('public.test'));
    const one = await lookedUp(guard, 'public.test', {});
    assert.deepEqual([one.error, one.address, one.family], [null, '93.184.216.34', 4]);
    for (const host of ['private.test', 'mixed.test', 'mixed6.test']) {
      for (const options of [{ all: true }, {}]) {
        assert.ok((await lookedUp(guard, host, options)).error instanceof AddressNotAllowedError, host);
      }
    }
    // A name that does not exist stays what it was: not a refusal.
    const missing = await lookedUp(guard, 'no-such-name.test', { all: true });
    assert.equal(missing.error?.code, 'ENOTFOUND');
  });
});

test('[R2][R3] creation refuses a written or looked-up non-public address, and accepts a public one and a name that cannot be looked up', async () => {
  const { createAddressGuard } = await load();
  const guard = createAddressGuard(new Set());
  await withLookup(async () => {
    for (const host of ['10.0.0.1', '[::1]', 'private.test', 'mixed.test', 'mixed6.test']) {
      assert.equal(await guard.refusesAtCreation(host), true, host);
    }
    for (const host of ['8.8.8.8', 'public.test', 'no-such-name.test']) {
      assert.equal(await guard.refusesAtCreation(host), false, host);
    }
  });
});

test('[R3] creation waits for the lookup for 5 seconds, then accepts the name', { timeout: 15_000 }, async () => {
  const { createAddressGuard } = await load();
  const guard = createAddressGuard(new Set());
  // Keeps the process alive while nothing else would.
  const alive = setTimeout(() => {}, 12_000);
  try {
    await withLookup(async () => {
      const started = Date.now();
      assert.equal(await guard.refusesAtCreation('private.test'), false);
      const waited = Date.now() - started;
      assert.ok(waited >= 4500 && waited < 7000, `waited ${waited} ms`);
    }, { hang: true });
  } finally {
    clearTimeout(alive);
  }
});

test('[R14][R15] ALLOWED_INTERNAL_HOSTS is a comma-separated list of names, none when unset', async () => {
  const { readAllowedInternalHosts } = await load();
  assert.deepEqual([...readAllowedInternalHosts({})], []);
  assert.deepEqual([...readAllowedInternalHosts({ NODE_ENV: 'production' })], []);
  assert.deepEqual([...readAllowedInternalHosts({ ALLOWED_INTERNAL_HOSTS: ' Fake-Shop, step-shop ,' })].sort(),
    ['fake-shop', 'step-shop']);
});

test('[R15] ALLOWED_INTERNAL_HOSTS is refused when NODE_ENV is production, naming the setting', async () => {
  const { readAllowedInternalHosts } = await load();
  assert.throws(() => readAllowedInternalHosts({ ALLOWED_INTERNAL_HOSTS: 'fake-shop', NODE_ENV: 'production' }),
    /ALLOWED_INTERNAL_HOSTS/);
});

test('[R14] an exempt name passes the lookup and creation in any letter case; other names and other spellings do not', async () => {
  const { createAddressGuard, readAllowedInternalHosts, AddressNotAllowedError } = await load();
  const guard = createAddressGuard(readAllowedInternalHosts({ ALLOWED_INTERNAL_HOSTS: 'FAKE-shop' }));
  await withLookup(async () => {
    for (const host of ['fake-shop', 'Fake-Shop']) {
      const found = await lookedUp(guard, host, { all: true });
      assert.equal(found.error, null, host);
      assert.deepEqual(found.address, addressesOf('fake-shop'), host);
      assert.equal(await guard.refusesAtCreation(host), false, host);
    }
    assert.ok((await lookedUp(guard, 'private.test', { all: true })).error instanceof AddressNotAllowedError);
    assert.equal(await guard.refusesAtCreation('private.test'), true);
    assert.equal(await guard.refusesAtCreation('172.20.0.5'), true, 'the raw address of the exempt name');
  });
});

// R22 slow lookups at creation leave the rest of the process able to look names up. Node runs only
// two lookups at once and cannot cancel one, so creation may hold one of the two.

// DNS knows none of the names, so that each goes on to the replaced lookup, in the order asked.
const NOT_IN_DNS = { a: 'ENOTFOUND', aaaa: 'ENOTFOUND' };

test('[R22][R3] creation runs one lookup at a time, drops those that waited too long, and checks again afterwards', { timeout: 20_000 }, async () => {
  const { createAddressGuard } = await load();
  const guard = createAddressGuard(new Set());
  await withDns(NOT_IN_DNS, async () => {
    const { lookup } = dns;
    const asked = [];
    const unanswered = [];
    dns.lookup = (host, options, callback) => {
      asked.push(host);
      unanswered.push(() => callback(Object.assign(new Error('timed out'), { code: 'EAI_AGAIN' })));
    };
    syncBuiltinESMExports();
    const alive = setTimeout(() => {}, 15_000);
    try {
      const slow = Array.from({ length: 8 }, (_, number) => guard.refusesAtCreation(`slow-${number}.test`));
      assert.deepEqual(await Promise.all(slow), Array(8).fill(false), 'not all accepted');
      assert.deepEqual(asked, ['slow-0.test'], 'more than one lookup held a thread');
      // The system resolver gives up at last. None of those that waited is looked up any more.
      unanswered.shift()();
      assert.deepEqual(asked, ['slow-0.test']);
    } finally {
      clearTimeout(alive);
      dns.lookup = lookup;
      syncBuiltinESMExports();
    }
    // Many quick lookups at once are all still checked.
    await withLookup(async () => {
      const quick = Array.from({ length: 20 }, (_, number) => guard.refusesAtCreation(number % 2 ? 'private.test' : 'public.test'));
      assert.deepEqual(await Promise.all(quick), Array.from({ length: 20 }, (_, number) => number % 2 === 1));
    });
  });
});

test('[R2][R22] localhost, and a name under it, is refused without being looked up, unless exempt', async () => {
  const { createAddressGuard, AddressNotAllowedError } = await load();
  const guard = createAddressGuard(new Set());
  await withDns(NOT_IN_DNS, async () => {
    await withLookup(async () => {
      for (const host of ['localhost', 'LocalHost.', 'shop.localhost']) {
        assert.equal(await guard.refusesAtCreation(host), true, host);
        assert.ok((await lookedUp(guard, host, { all: true })).error instanceof AddressNotAllowedError, host);
      }
    }, { hang: true });
    await withLookup(async () => {
      assert.equal(await createAddressGuard(new Set(['localhost'])).refusesAtCreation('localhost'), false);
    });
  });
});

// DNS itself is replaced too from here on, so that nothing depends on how a real server answers.

// Replaces the questions to DNS and the network interfaces of the machine. `a` and `aaaa` are the
// answers: a list of addresses, an error code, or 'silent' for none until the question is given up.
async function withDns({ a, aaaa, interfaces = ['IPv4'] }, body) {
  const { prototype } = dns.promises.Resolver;
  const original = { resolve4: prototype.resolve4, resolve6: prototype.resolve6, cancel: prototype.cancel };
  const { networkInterfaces } = os;
  const silent = new Map();
  const fail = (code) => Object.assign(new Error(`query ${code}`), { code });
  const answer = (given) => async function () {
    if (Array.isArray(given)) return given;
    if (given !== 'silent') throw fail(given);
    return new Promise((_, reject) => silent.set(this, [...(silent.get(this) ?? []), reject]));
  };
  prototype.resolve4 = answer(a);
  prototype.resolve6 = answer(aaaa);
  prototype.cancel = function () {
    for (const reject of silent.get(this) ?? []) reject(fail('ECANCELLED'));
  };
  const own = { internal: true, family: 'IPv4', address: '127.0.0.1' };
  const outside = { IPv4: '172.20.0.9', IPv6: '2001:db9::9' };
  // A link-local address, which every interface has, gives no way to the internet.
  const linkLocal = { internal: false, family: 'IPv6', address: 'fe80::1' };
  os.networkInterfaces = () => ({
    lo: [own],
    eth0: [linkLocal, ...interfaces.map((family) => ({ internal: false, family, address: outside[family] }))],
  });
  syncBuiltinESMExports();
  // Keeps the process alive while nothing else would.
  const alive = setTimeout(() => {}, 12_000);
  try {
    return await body();
  } finally {
    clearTimeout(alive);
    Object.assign(prototype, original);
    os.networkInterfaces = networkInterfaces;
    syncBuiltinESMExports();
  }
}

const V4 = '93.184.216.34';
const V6 = '2606:4700:4700::1111';
// As `net.connect` asks: only addresses of a kind that the machine can reach.
const connecting = { all: true, hints: dns.ADDRCONFIG };
const given = (found) => found.address.map(({ address }) => address);

test('[R10][R13] a connection gets addresses only of a kind the machine has: no IPv6 address without IPv6', async () => {
  const { createAddressGuard } = await load();
  const guard = createAddressGuard(new Set());
  const answers = { a: [V4], aaaa: [V6] };
  await withDns(answers, async () => assert.deepEqual(given(await lookedUp(guard, 'dual.test', connecting)), [V4]));
  await withDns({ ...answers, interfaces: ['IPv4', 'IPv6'] }, async () =>
    assert.deepEqual(given(await lookedUp(guard, 'dual.test', connecting)), [V4, V6]));
  // A name with only IPv6 keeps it: the connection then fails as it did before.
  await withDns({ a: 'ENODATA', aaaa: [V6] }, async () =>
    assert.deepEqual(given(await lookedUp(guard, 'v6.test', connecting)), [V6]));
  // An internal IPv6 address refuses the name all the same, though it would not be connected to.
  const { AddressNotAllowedError } = await load();
  await withDns({ a: [V4], aaaa: ['fd00::1'] }, async () => {
    assert.ok((await lookedUp(guard, 'mixed6.test', connecting)).error instanceof AddressNotAllowedError);
    assert.equal(await guard.refusesAtCreation('mixed6.test'), true);
  });
});

for (const failure of ['ESERVFAIL', 'ECONNREFUSED', 'EREFUSED', 'ETIMEOUT', 'silent']) {
  test(`[R10][R22] when DNS answers ${failure}, the lookup of Node is used, and its addresses are checked`, { timeout: 15_000 }, async () => {
    const { createAddressGuard, AddressNotAllowedError } = await load();
    const guard = createAddressGuard(new Set());
    await withDns({ a: failure, aaaa: failure }, () => withLookup(async () => {
      assert.deepEqual((await lookedUp(guard, 'public.test', { all: true })).address, addressesOf('public.test'));
      assert.ok((await lookedUp(guard, 'private.test', { all: true })).error instanceof AddressNotAllowedError);
      assert.equal(await guard.refusesAtCreation('private.test'), true);
    }));
  });
}
