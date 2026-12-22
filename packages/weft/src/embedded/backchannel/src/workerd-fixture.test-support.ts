import { createRuntimeSmokeHandler } from './runtime-smoke.ts';

export const handler = createRuntimeSmokeHandler();

type WorkerSocket = WebSocket & { accept(): void };
declare const WebSocketPair: new () => { 0: WorkerSocket; 1: WorkerSocket };

async function upgradeSocket(request: Request): Promise<WorkerSocket | undefined> {
  const pair = new WebSocketPair();
  const server = pair[1];
  const accepted = await handler.upgrade(request, {
    upgrade(_request, { data }) {
      const socket = {
        data,
        send: (message: string) => server.send(message),
        close: (code?: number, reason?: string) => server.close(code, reason),
      };
      server.accept();
      handler.websocket.open(socket);
      server.addEventListener('message', (event) => {
        if (typeof event.data === 'string') handler.websocket.message(socket, event.data);
      });
      server.addEventListener('close', () => handler.websocket.close(socket));
      return true;
    },
  });
  return accepted ? pair[0] : undefined;
}

export async function exchangeWebSocket(url: URL, request: string): Promise<string> {
  const socket = await upgradeSocket(new Request(url, { headers: { upgrade: 'websocket' } }));
  if (socket === undefined) throw new Error('Worker WebSocket upgrade failed');
  socket.accept();
  try {
    const reply = new Promise<string>((resolve, reject) => {
      socket.addEventListener(
        'message',
        (event) => {
          if (typeof event.data === 'string') resolve(event.data);
          else reject(new Error('Worker WebSocket returned a non-text frame'));
        },
        { once: true },
      );
      socket.addEventListener('error', () => reject(new Error('Worker WebSocket failed')), {
        once: true,
      });
    });
    socket.send(request);
    return await reply;
  } finally {
    socket.close();
  }
}

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade') !== 'websocket') return handler(request);
    const socket = await upgradeSocket(request);
    if (socket === undefined) return new Response('Upgrade rejected', { status: 400 });
    return new Response(null, { status: 101, webSocket: socket } as ResponseInit);
  },
};
