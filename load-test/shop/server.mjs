// The load shop (ticket #36): serves the pages of the load test, under any host name. No dependencies.
//   GET /item/<n>   <span id="price"> with the price of item n, `$<n>.99`. The seed stores that
//                   price as the Baseline, so a Check of a fixed item finds it unchanged.
// CHANGE_PERCENT (0 to 100, default 1): every round(100 / CHANGE_PERCENT)-th item (20, 40, ... at 5)
// shows its price with the current 15-minute period number, so it changes every 15 minutes and its
// first Check finds a Change. 0 means no item changes.
import { createServer } from 'node:http';

const PERIOD_MS = 15 * 60 * 1000;

const setting = process.env.CHANGE_PERCENT ?? '1';
const percent = Number(setting);
if (!/^\d+(\.\d+)?$/.test(setting) || percent > 100) {
  console.error('Setting CHANGE_PERCENT must be a number from 0 to 100');
  process.exit(1);
}
const every = percent > 0 ? Math.round(100 / percent) : 0;

createServer((request, response) => {
  const match = new URL(request.url, 'http://load-shop').pathname.match(/^\/item\/(\d+)$/);
  if (request.method !== 'GET' || !match) {
    response.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
    return;
  }
  const n = Number(match[1]);
  const changing = every > 0 && n % every === 0;
  const price = `$${n}.99${changing ? ` (period ${Math.floor(Date.now() / PERIOD_MS)})` : ''}`;
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(`<!doctype html><html><head><title>Item ${n}</title></head><body><span id="price">${price}</span></body></html>`);
}).listen(8080, '0.0.0.0');
