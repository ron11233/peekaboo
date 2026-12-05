// A website that records everything that reaches it, for the tests of address blocking (ticket #21).
// Run twice: as an internal target, which must never be reached, and as a website at a public
// address. No dependencies.
//   HTTP on 8080                   serves the pages set for it, else 404; POST /echo answers the body
//   WebSocket on 8080              answers the handshake and sends the text "socket works"
//   TCP and UDP on 9000            only count what arrives
//   PUT /_control/pages/<path>     sets the page at /<path>: { status, headers, body }
//   GET /_control/log              { requests: [url], tcp: n, udp: n }
//   DELETE /_control/log           forgets them
import { createHash } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';

const PAGES = '/_control/pages/';
const pages = new Map();
let log = { requests: [], tcp: 0, udp: 0 };

const readBody = async (request) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
};

const server = createServer(async (request, response) => {
  const { pathname } = new URL(request.url, 'http://internal');
  if (pathname.startsWith(PAGES) && request.method === 'PUT') {
    pages.set(`/${pathname.slice(PAGES.length)}`, JSON.parse(await readBody(request)));
    return response.writeHead(204).end();
  }
  if (pathname === '/_control/log') {
    if (request.method === 'DELETE') log = { requests: [], tcp: 0, udp: 0 };
    response.writeHead(200, { 'content-type': 'application/json' });
    return response.end(JSON.stringify(log));
  }
  log.requests.push(request.url);
  if (pathname === '/echo') {
    const body = await readBody(request);
    response.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
    return response.end(`${request.method} ${body}`);
  }
  const page = pages.get(pathname);
  if (!page) return response.writeHead(404).end('Not found');
  const { status = 200, headers = {}, body = '' } = page;
  response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers });
  response.end(body);
});

server.on('upgrade', (request, socket) => {
  log.requests.push(request.url);
  socket.on('error', () => {});
  const accept = createHash('sha1')
    .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
  const text = Buffer.from('socket works');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
});
server.listen(8080, '0.0.0.0');

createTcpServer((socket) => {
  log.tcp += 1;
  socket.on('error', () => {});
  socket.destroy();
}).listen(9000, '0.0.0.0');

const udp = createSocket('udp4');
udp.on('message', () => (log.udp += 1));
udp.bind(9000, '0.0.0.0');
