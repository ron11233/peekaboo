// What the seed and the report of the load test share (ticket #36).

// A LIKE pattern for the Google subject of every load-test User: `load-test-0001`, ... Real Users'
// subjects come from Google and never start like this.
export const LOAD_TEST_SUBJECTS = 'load-test-%';

// The k-th host name of the load shop, from 1: `shop-001.load-shop` by default, the names that
// load-test/generate-compose.mjs gives the load shop. On AWS the domain is the shop's sslip.io name
// (ticket #37), such as `shop-001.3-80-1-2.sslip.io`.
export const loadShopHost = (k: number, domain = 'load-shop') => `shop-${String(k).padStart(3, '0')}.${domain}`;
