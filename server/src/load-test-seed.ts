import { DataSource } from 'typeorm';
import { databaseOptions } from './database/database-options.js';
import { checkLoadShop, readSeedSettings, seed } from './load-test/seed.js';

// Writes the Watches of the load test (ticket #36): `LOAD_TEST_SEED=yes node dist/load-test-seed.js`.
// Settings: WATCH_COUNT (10000), HOST_COUNT (50, at most 50), DUE_SPREAD_MINUTES (15) and
// BROWSER_PERCENT (10), and for AWS (ticket #37) LOAD_SHOP_DOMAIN (load-shop) and LOAD_TEST_EMAIL
// (load-{n}@load-test.invalid). Nothing is written if a setting is wrong or the load shop does not answer.
try {
  const settings = readSeedSettings(process.env);
  await checkLoadShop(settings.shopDomain);
  const dataSource = await new DataSource(databaseOptions()).initialize();
  try {
    const { users, deleted } = await seed(dataSource, settings);
    console.log(
      `Deleted ${deleted} earlier load-test User(s). Wrote ${settings.watchCount} Active Watch(es) on ` +
        `${settings.hostCount} website(s) for ${users} User(s), ${settings.browserPercent}% read by browser, ` +
        `first due over the next ${settings.dueSpreadMinutes} minute(s).`,
    );
  } finally {
    await dataSource.destroy();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
