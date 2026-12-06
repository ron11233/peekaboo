// A forward proxy for one browser, so that every connection of a page goes through the address
// check and to a checked address. Plain HTTP arrives as requests for a full address; HTTPS and
// WebSockets arrive as CONNECT, a tunnel whose content the proxy does not see.
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { pipeline } from 'node:stream';
import { AddressNotAllowedError, LookupFault, withoutBrackets, type AddressGuard } from './address-guard.js';

// As much as Chromium accepts; Node's default of 16 KB would break some sites.
const MAX_HEADER_BYTES = 256 * 1024;
// Headers that are about one connection only, and so are not passed on.
const CONNECTION_HEADERS = ['connection', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'upgrade'];

function endToEnd(rawHeaders: string[]): string[] {
  const kept: string[] = [];
  for (let at = 0; at < rawHeaders.length; at += 2) {
    if (!CONNECTION_HEADERS.includes(rawHeaders[at].toLowerCase())) kept.push(rawHeaders[at], rawHeaders[at + 1]);
  }
  return kept;
}

export class BrowserProxy {
  // Host names refused since the last `reset`, as a URL parser writes them.
  readonly refused = new Set<string>();
  // An error of the proxy itself, not of the page, since the last `reset`.
  fault?: Error;
  // Whether more than `maxBytes` came back from sites since the last `reset`. Every connection was then
  // cut off, and `onTooLarge` called.
  tooLarge = false;
  onTooLarge?: () => void;

  private received = 0;

  private readonly server = createServer({ maxHeaderSize: MAX_HEADER_BYTES });
  private readonly sockets = new Set<Socket>();

  private constructor(
    private readonly guard: AddressGuard,
    private readonly maxBytes: number,
  ) {
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });
    this.server.on('request', (request, response) => this.forward(request, response));
    this.server.on('connect', (request, socket, head) => this.tunnel(request, socket as Socket, head));
  }

  // Listens on this machine only, on a free port. `maxBytes` limits what one read gets back from sites,
  // as sent over the network.
  static async start(guard: AddressGuard, maxBytes: number): Promise<BrowserProxy> {
    const proxy = new BrowserProxy(guard, maxBytes);
    await new Promise<void>((resolve, reject) => {
      proxy.server.once('error', reject);
      proxy.server.listen(0, '127.0.0.1', resolve);
    });
    return proxy;
  }

  get address(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  reset(): void {
    this.refused.clear();
    this.fault = undefined;
    this.received = 0;
    this.tooLarge = false;
  }

  close(): void {
    this.server.close();
    // Tunnels too, which the server no longer counts as its connections.
    for (const socket of this.sockets) socket.destroy();
  }

  private count(chunk: Buffer): void {
    this.received += chunk.length;
    if (this.tooLarge || this.received <= this.maxBytes) return;
    this.tooLarge = true;
    for (const socket of this.sockets) socket.destroy();
    this.onTooLarge?.();
  }

  // The status for a target that could not be connected to.
  private statusOf(error: Error, host: string): 403 | 502 {
    if (error instanceof LookupFault) this.fault = error;
    if (!(error instanceof AddressNotAllowedError)) return 502;
    this.refused.add(host);
    return 403;
  }

  private forward(request: IncomingMessage, response: ServerResponse): void {
    let host = '';
    const fail = (error: Error) => {
      if (response.headersSent) return void response.destroy();
      response.writeHead(this.statusOf(error, host), { 'content-length': 0 }).end();
    };
    try {
      const url = new URL(request.url ?? '');
      host = url.hostname;
      this.guard.checkWritten(host);
      const upstream = httpRequest({
        host: withoutBrackets(host),
        port: url.port || 80,
        method: request.method,
        path: `${url.pathname}${url.search}`,
        headers: endToEnd(request.rawHeaders),
        lookup: this.guard.lookup,
        maxHeaderSize: MAX_HEADER_BYTES,
        // A connection of its own, so that every request is checked.
        agent: false,
      });
      upstream.on('response', (answer) => {
        try {
          response.sendDate = false;
          response.writeHead(answer.statusCode!, answer.statusMessage, endToEnd(answer.rawHeaders));
          answer.on('data', (chunk: Buffer) => this.count(chunk));
          // A download that breaks off also breaks off the browser's.
          pipeline(answer, response, () => {});
        } catch {
          // An answer that cannot be passed on is a problem with the page.
          upstream.destroy();
          response.destroy();
        }
      });
      upstream.on('upgrade', (_, socket) => (socket.destroy(), response.destroy()));
      upstream.on('error', fail);
      response.on('close', () => upstream.destroy());
      request.pipe(upstream);
    } catch (error) {
      this.catch(error as Error, host, fail);
    }
  }

  private tunnel(request: IncomingMessage, client: Socket, head: Buffer): void {
    let host = '';
    let open = false;
    const fail = (error: Error) => {
      if (open) return void client.destroy();
      client.end(`HTTP/1.1 ${this.statusOf(error, host)} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    };
    client.on('error', () => client.destroy());
    try {
      const url = new URL(`http://${request.url}`);
      host = url.hostname;
      this.guard.checkWritten(host);
      const upstream = connect({ host: withoutBrackets(host), port: Number(url.port || 80), lookup: this.guard.lookup });
      upstream.once('connect', () => {
        open = true;
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(head);
        upstream.on('data', (chunk: Buffer) => this.count(chunk));
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on('error', fail);
      client.on('close', () => upstream.destroy());
    } catch (error) {
      this.catch(error as Error, host, fail);
    }
  }

  // Thrown while setting up a request: a refused written address, or else a fault of our own.
  private catch(error: Error, host: string, fail: (error: Error) => void): void {
    if (!(error instanceof AddressNotAllowedError)) this.fault = error;
    fail(error);
  }
}
