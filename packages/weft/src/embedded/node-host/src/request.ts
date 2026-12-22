import type { IncomingMessage } from 'node:http';
import type { Socket as NodeSocket } from 'node:net';
import { Readable } from 'node:stream';

const requestAbortControllers = new WeakMap<
  Request,
  { controller: AbortController; socket: NodeSocket; incoming: IncomingMessage; abort: () => void }
>();
const socketAbortControllers = new WeakMap<NodeSocket, Set<AbortController>>();

function requestUrl(
  request: IncomingMessage,
  hostname: string,
  port: number,
  secure: boolean,
): URL {
  const host = request.headers.host ?? `${hostname}:${port}`;
  return new URL(request.url ?? '/', `${secure ? 'https' : 'http'}://${host}`);
}

export function requestFromIncoming(
  request: IncomingMessage,
  hostname: string,
  port: number,
  secure: boolean,
): Request {
  const method = request.method ?? 'GET';
  // The Fetch Standard forbids these methods, regardless of the runtime's Request behavior.
  if (/^(?:CONNECT|TRACE|TRACK)$/i.test(method)) throw new TypeError('Forbidden request method');
  const url = requestUrl(request, hostname, port, secure);
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  const controller = new AbortController();
  const init: RequestInit & { duplex?: 'half' } = {
    headers,
    method,
    signal: controller.signal,
  };
  if (method !== 'GET' && method !== 'HEAD') {
    init.body = Readable.toWeb(request) as unknown as ReadableStream;
    init.duplex = 'half';
  }
  const fetchRequest = new Request(url, init);
  let controllers = socketAbortControllers.get(request.socket);
  if (controllers === undefined) {
    controllers = new Set();
    socketAbortControllers.set(request.socket, controllers);
    request.socket.once('close', () => {
      for (const active of controllers ?? []) active.abort();
      socketAbortControllers.delete(request.socket);
    });
  }
  controllers.add(controller);
  const abort = () => controller.abort();
  request.once('aborted', abort);
  requestAbortControllers.set(fetchRequest, {
    controller,
    socket: request.socket,
    incoming: request,
    abort,
  });
  return fetchRequest;
}

export function releaseRequestAbort(request: Request): void {
  const entry = requestAbortControllers.get(request);
  if (entry === undefined) return;
  entry.incoming.off('aborted', entry.abort);
  socketAbortControllers.get(entry.socket)?.delete(entry.controller);
  requestAbortControllers.delete(request);
}
