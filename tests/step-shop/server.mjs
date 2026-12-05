// A fake shop whose answers can differ from request to request, for the browser tests (ticket #19):
// the plain request and the browser then see different things, and an answer can be slow, never come
// or break the connection. No dependencies.
//   PUT /_control/pages/<path>     sets the answers of /<path>: { answers: [...] }. The nth request
//                                  gets the nth answer, later ones the last. An answer can hold
//                                  status (200), headers ({}), body (''), delayMs (0), drop (false:
//                                  close the connection) and hang (false: never answer).
//   GET /_control/requests/<path>  lists the requests that asked for /<path>, as { headers, at }.
import { createServer } from 'node:http';

const PAGES = '/_control/pages/';
const REQUESTS = '/_control/requests/';
const pages = new Map();
const requests = new Map();

createServer(async (request, response) => {
  const { pathname } = new URL(request.url, 'http://step-shop');
  if (pathname.startsWith(PAGES) && request.method === 'PUT') {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const key = `/${pathname.slice(PAGES.length)}`;
    pages.set(key, JSON.parse(Buffer.concat(chunks).toString('utf8')).answers);
    requests.delete(key);
    response.writeHead(204).end();
    return;
  }
  if (pathname.startsWith(REQUESTS) && request.method === 'GET') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(requests.get(`/${pathname.slice(REQUESTS.length)}`) ?? []));
    return;
  }
  const seen = requests.get(pathname) ?? [];
  const answers = pages.get(pathname);
  if (!answers) {
    response.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
    return;
  }
  requests.set(pathname, [...seen, { headers: request.headers, at: Date.now() }]);
  const { status = 200, headers = {}, body = '', delayMs = 0, drop = false, hang = false } =
    answers[Math.min(seen.length, answers.length - 1)];
  if (drop) return request.socket.destroy();
  if (hang) return;
  setTimeout(() => {
    response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers });
    response.end(body);
  }, delayMs);
}).listen(8080, '0.0.0.0');
