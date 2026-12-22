import type { DataSource } from 'typeorm';
import { CHECK_INTERVAL_MINUTES } from '../watches/check-interval.js';
import { LOAD_TEST_SUBJECTS, loadShopHost } from './load-test-users.js';

// What the seed writes. Read from the environment, see readSeedSettings.
export interface SeedSettings {
  watchCount: number;
  hostCount: number;
  dueSpreadMinutes: number;
  browserPercent: number;
  // The domain of the load shop's host names, and the email of each User with {n} for its number.
  shopDomain: string;
  email: string;
}

// As many as the load test overlay gives the load shop host names.
export const MAX_HOSTS = 50;
const WATCHES_PER_USER = 20;
const BATCH_SIZE = 1000;

// A whole number from `min` to `max`, or the default when unset. The error names the setting.
function wholeNumber(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const value = env[name];
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new Error(`Setting ${name} must be a whole number from ${min} to ${max}`);
  }
  return Number(value);
}

// A host name, or the end of one: letters, digits and hyphens, in labels separated by dots.
const DOMAIN = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))*$/i;

// Refuses to run unless LOAD_TEST_SEED=yes, because the seed deletes the earlier load-test Users.
export function readSeedSettings(env: NodeJS.ProcessEnv): SeedSettings {
  if (env.LOAD_TEST_SEED !== 'yes') {
    throw new Error('Setting LOAD_TEST_SEED must be "yes": the seed deletes the earlier load-test Users and writes new ones');
  }
  return {
    watchCount: wholeNumber(env, 'WATCH_COUNT', 10_000, 1, 1_000_000),
    hostCount: wholeNumber(env, 'HOST_COUNT', MAX_HOSTS, 1, MAX_HOSTS),
    dueSpreadMinutes: wholeNumber(env, 'DUE_SPREAD_MINUTES', 15, 0, 1440),
    browserPercent: wholeNumber(env, 'BROWSER_PERCENT', 10, 0, 100),
    shopDomain: domainSetting(env.LOAD_SHOP_DOMAIN ?? 'load-shop'),
    email: emailSetting(env.LOAD_TEST_EMAIL ?? 'load-{n}@load-test.invalid'),
  };
}

function domainSetting(value: string): string {
  if (!DOMAIN.test(value)) throw new Error('Setting LOAD_SHOP_DOMAIN must be a domain name, such as load-shop');
  return value;
}

// {n} keeps the Users' emails apart.
function emailSetting(value: string): string {
  if (!value.includes('{n}') || /\s/.test(value)) {
    throw new Error('Setting LOAD_TEST_EMAIL must be an email address with {n} for the User number, such as load-{n}@load-test.invalid');
  }
  return value;
}

// The page of item n, as the load shop serves it under every host name.
const pageAddress = (host: string, n: number) => `http://${host}:8080/item/${n}`;

// Fails with a clear message if the load shop does not answer, as this container sees it.
export async function checkLoadShop(domain: string): Promise<void> {
  const address = pageAddress(loadShopHost(1, domain), 1);
  let problem: string;
  try {
    const response = await fetch(address, { signal: AbortSignal.timeout(5000) });
    if (response.ok) return;
    problem = `it answered ${response.status}`;
  } catch (error) {
    problem = error instanceof Error ? `${error.message}${error.cause instanceof Error ? ` (${error.cause.message})` : ''}` : String(error);
  }
  throw new Error(
    `The load shop does not answer at ${address}: ${problem}. Start it first (README, "Load test").`,
  );
}

// Deletes the earlier load-test Users, whose Watches, Checks, Changes and Alerts go with them, then
// writes the Users, with the email setting's {n} replaced by their number, and their Active Watches with their page-check jobs. Watch i (from 0) reads item i + 1 on host i mod
// hostCount + 1, belongs to User i / 20 + 1, is read by browser every round(100 / browserPercent)-th
// Watch from the first, and is first due i / watchCount of the spread after now. Its Baseline is the
// fixed price the load shop shows for the item (load-test/shop/server.mjs), so only a changing item
// finds a Change.
export async function seed(dataSource: DataSource, settings: SeedSettings): Promise<{ users: number; deleted: number }> {
  const { watchCount, hostCount, dueSpreadMinutes, browserPercent, shopDomain, email } = settings;
  const [, deleted] = await dataSource.query(`DELETE FROM users WHERE google_subject LIKE $1`, [LOAD_TEST_SUBJECTS]);
  const users = Math.ceil(watchCount / WATCHES_PER_USER);
  await dataSource.query(
    `INSERT INTO users (google_subject, email)
     SELECT 'load-test-' || s, replace($2, '{n}', s)
     FROM (SELECT lpad(u::text, greatest(4, length(u::text)), '0') AS s FROM generate_series(1, $1::int) u) t`,
    [users, email],
  );
  const [{ base }] = await dataSource.query(`SELECT now() AS base`);
  const browserEvery = browserPercent > 0 ? Math.round(100 / browserPercent) : 0;
  // One statement, and so one transaction, per batch.
  for (let from = 0; from < watchCount; from += BATCH_SIZE) {
    const to = Math.min(from + BATCH_SIZE, watchCount) - 1;
    const rows = Array.from({ length: to - from + 1 }, (unused, k) => {
      const i = from + k;
      const host = loadShopHost((i % hostCount) + 1, shopDomain);
      return {
        subject: `load-test-${String(Math.floor(i / WATCHES_PER_USER) + 1).padStart(4, '0')}`,
        address: pageAddress(host, i + 1),
        host,
        price: `$${i + 1}.99`,
        method: browserEvery > 0 && i % browserEvery === 0 ? 'browser' : 'plain',
        dueSeconds: (i / watchCount) * dueSpreadMinutes * 60,
      };
    });
    const column = <K extends keyof (typeof rows)[number]>(key: K) => rows.map((row) => row[key]);
    // Each Watch with its page-check job, as Confirm creates them, its first execution at its due time.
    await dataSource.query(
      `WITH r AS (
         SELECT * FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::float8[])
           AS r(subject, address, host, price, method, due_seconds)),
       w AS (
         INSERT INTO watches (user_id, page_address, website, selector, alternative_selectors, status, observed_value,
           baseline, reading_method, confirmed_at)
         SELECT u.id, r.address, r.host, '#price', '{}', 'active', r.price, r.price, r.method, $1::timestamptz
         FROM r JOIN users u ON u.google_subject = r.subject
         RETURNING id, user_id, page_address, website, reading_method),
       j AS (
         INSERT INTO jobs (task_id, user_id, params, interval_minutes, queue, rate_limit_key)
         SELECT 'page-check', w.user_id, jsonb_build_object('watchId', w.id), $8,
           CASE w.reading_method WHEN 'browser' THEN 'browser-check' ELSE 'plain-check' END, w.website
         FROM w
         RETURNING id, user_id, params)
       INSERT INTO job_executions (job_id, user_id, scheduled_at)
       SELECT j.id, j.user_id, $1::timestamptz + r.due_seconds * interval '1 second'
       FROM j JOIN w ON w.id = (j.params ->> 'watchId')::uuid JOIN r ON r.address = w.page_address`,
      [base, column('subject'), column('address'), column('host'), column('price'), column('method'), column('dueSeconds'), CHECK_INTERVAL_MINUTES],
    );
  }
  return { users, deleted };
}
