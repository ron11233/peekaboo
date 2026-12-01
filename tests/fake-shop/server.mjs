// A fake shop for the first Check tests (ticket #56). No dependencies.
//   PUT /_control/pages/<path>     sets the page served at /<path>. The JSON body can hold
//                                  status (200), contentType ('text/html; charset=utf-8'),
//                                  headers ({}), body ('') and encoding ('utf8' or 'latin1').
//   GET /_control/requests/<path>  lists the requests that asked for /<path>, as { headers }.
// Every other path serves the page that was set for it, or answers 404.
import { createServer } from 'node:http';

const CONTROL = '/_control/';
const pages = new Map();
const requests = new Map();

const readBody = async (request) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
};

createServer(async (request, response) => {
  const { pathname } = new URL(request.url, 'http://fake-shop');
  if (pathname.startsWith(`${CONTROL}pages/`) && request.method === 'PUT') {
    const key = `/${pathname.slice(`${CONTROL}pages/`.length)}`;
    const { status = 200, contentType = 'text/html; charset=utf-8', headers = {}, body = '', encoding = 'utf8' } =
      JSON.parse(await readBody(request));
    pages.set(key, { status, headers: { 'content-type': contentType, ...headers }, body: Buffer.from(body, encoding) });
    requests.delete(key);
    response.writeHead(204).end();
    return;
  }
  if (pathname.startsWith(`${CONTROL}requests/`) && request.method === 'GET') {
    const key = `/${pathname.slice(`${CONTROL}requests/`.length)}`;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(requests.get(key) ?? []));
    return;
  }
  if (pathname.startsWith(CONTROL)) {
    response.writeHead(404).end();
    return;
  }
  requests.set(pathname, [...(requests.get(pathname) ?? []), { headers: request.headers }]);
  const page = pages.get(pathname);
  if (!page) {
    response.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
    return;
  }
  response.writeHead(page.status, page.headers);
  response.end(page.body);
}).listen(8080, '0.0.0.0');
