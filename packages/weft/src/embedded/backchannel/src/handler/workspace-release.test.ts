import { expect, test } from 'bun:test';
import { z } from 'zod';
import { defineOperation } from '../operation-registry.ts';
import { principalFromApiKey, type AuthenticatedPrincipal } from '../principal.ts';
import { createOperationHandler } from './operation-handler.ts';
import {
  answerWithinWorkspace,
  createWorkspaceRevalidation,
  guardWorkspaceResponse,
} from './workspace-release.ts';

function principal(): AuthenticatedPrincipal {
  return {
    ...principalFromApiKey({ subject: 'credential', scopes: ['workflows:read'] }),
    workspace: {
      version: 1,
      workspaceId: 'workspace-a',
      actorId: 'actor-a',
      actorKind: 'user',
      owner: 'opaque-owner-a',
      membershipRevision: 'revision-1',
      capabilities: ['workspace:use'],
    },
  };
}

test('workspace revalidation pins identity but accepts a new current membership revision', async () => {
  const original = principal();
  let current = original;
  const check = createWorkspaceRevalidation(
    async () => ({ method: 'api-key', principal: current }),
    new Request('http://localhost/stream'),
    original,
  );
  expect(await check?.()).toBe(true);
  current = { ...current, workspace: { ...original.workspace!, membershipRevision: 'revision-2' } };
  expect(await check?.()).toBe(true);
  current = { ...current, workspace: { ...original.workspace!, actorId: 'actor-b' } };
  expect(await check?.()).toBe(false);
});

test('browser session revalidation refuses a changed membership revision', async () => {
  const original: AuthenticatedPrincipal = { ...principal(), method: 'browser-session' };
  let current = original;
  const check = createWorkspaceRevalidation(
    async () => ({ method: 'browser-session', principal: current }),
    new Request('https://example.test/stream'),
    original,
  );
  expect(await check?.()).toBe(true);
  current = { ...current, workspace: { ...original.workspace!, membershipRevision: 'revision-2' } };
  expect(await check?.()).toBe(false);
});

test('workspace revalidation fails closed when authentication throws', async () => {
  const check = createWorkspaceRevalidation(
    async () => {
      throw new Error('authentication unavailable');
    },
    new Request('http://localhost/stream'),
    principal(),
  );

  expect(await check?.()).toBe(false);
});

const JSON_HEADERS = { 'content-type': 'application/json' };

/**
 * A handler whose one caller the test can change while that caller's body is still arriving: an
 * operation on `/jsonrpc`, and a mounted adapter that records entry before reading any bytes.
 */
function held(method: 'browser-session' | 'api-key' = 'api-key', maxRequestBodyBytes?: number) {
  const caller = { value: principalWith(method) as AuthenticatedPrincipal | undefined };
  const stored: unknown[] = [];
  const received: Request[] = [];
  const handler = createOperationHandler({
    host: {},
    ...(maxRequestBodyBytes === undefined ? {} : { maxRequestBodyBytes }),
    authenticate: async () =>
      caller.value === undefined
        ? new Response('Authentication required', { status: 401 })
        : { method, principal: caller.value },
    operations: [
      defineOperation({
        name: 'probe.store',
        mcpExposable: false,
        summary: 'Store a value',
        destructive: false,
        inputSchema: z.object({ value: z.string() }),
        outputSchema: z.object({}),
        access: { kind: 'public' },
        transports: {
          http: false,
          jsonRpcHttp: true,
          jsonRpcWebSocket: false,
          jsonRpcStdio: false,
        },
        unknownKeyPolicy: { http: 'reject', jsonRpc: 'reject' },
        invoke: async ({ input }) => {
          stored.push(input.value);
          return {};
        },
      }),
    ],
    mounts: [
      {
        pathPrefix: '/adapter',
        fetch: async (request) => {
          received.push(request);
          if (request.headers.get('content-type') === 'application/octet-stream') {
            return new Response(request.body);
          }
          stored.push(await request.json().then((body: { value: string }) => body.value));
          return new Response('stored');
        },
      },
    ],
  });
  /** Send the body in two parts, running `meanwhile` once the handler is waiting for the second. */
  const send = async (path: string, text: string, meanwhile: () => void) => {
    const waiting = Promise.withResolvers<void>();
    const rest = Promise.withResolvers<void>();
    const encoder = new TextEncoder();
    let sent = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          sent += 1;
          if (sent === 1) return controller.enqueue(encoder.encode(text.slice(0, 5)));
          waiting.resolve();
          await rest.promise;
          controller.enqueue(encoder.encode(text.slice(5)));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const answered = handler(
      new Request(`http://localhost${path}`, { method: 'POST', body, headers: JSON_HEADERS }),
    );
    const early = await Promise.race([waiting.promise, answered]);
    if (early !== undefined) throw new Error(`Answered ${early.status} before the body arrived.`);
    meanwhile();
    rest.resolve();
    return answered;
  };
  return { caller, stored, received, handler, send };
}

function principalWith(method: 'browser-session' | 'api-key'): AuthenticatedPrincipal {
  const original = principal();
  return {
    ...original,
    method,
    workspace: { ...original.workspace!, capabilities: ['workspace:use', 'workspace:manage'] },
  };
}

const exchanges = [
  [
    '/jsonrpc',
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'probe.store', params: { value: 'written' } }),
  ],
  ['/adapter', JSON.stringify({ value: 'written' })],
] as const;

type Caller = ReturnType<typeof held>['caller'];

const losses: readonly [string, (caller: Caller) => void][] = [
  ['the credential stops verifying', (caller) => (caller.value = undefined)],
  [
    'the caller loses a capability',
    (caller) => {
      const current = caller.value!;
      caller.value = {
        ...current,
        workspace: { ...current.workspace!, capabilities: ['workspace:use'] },
      };
    },
  ],
  [
    'the caller is removed from the workspace',
    (caller) => {
      const { workspace: _removed, ...rest } = caller.value!;
      caller.value = rest;
    },
  ],
];

for (const [path, text] of exchanges) {
  test.each(losses)(
    `nothing sent to ${path} is acted on when %s while the body arrives`,
    async (_name, lose) => {
      const { caller, stored, received, send } = held();
      const response = await send(path, text, () => lose(caller));
      expect(response.status).toBe(403);
      expect(stored).toEqual([]);
      expect(received).toEqual([]);
    },
  );

  test(`an unchanged caller's body sent to ${path} in parts is acted on`, async () => {
    const { stored, received, send } = held('browser-session');
    let enteredEarly = false;
    const response = await send(path, text, () => {
      enteredEarly = received.length !== 0;
    });
    expect(enteredEarly).toBe(false);
    expect(response.status).toBe(200);
    expect(stored).toEqual(['written']);
    expect(received).toHaveLength(path === '/adapter' ? 1 : 0);
  });
}

test('a workspace mount receives the exact binary upload, headers and signal at the byte limit', async () => {
  const { handler, received } = held('api-key', 3);
  const abort = new AbortController();
  const url = 'https://example.test/adapter/file?version=3';
  const bytes = new Uint8Array([0, 255, 128]);
  const response = await handler(
    new Request(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream', 'x-test': 'carried' },
      body: bytes,
      signal: abort.signal,
    }),
  );
  expect(response.status).toBe(200);
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  expect(received).toHaveLength(1);
  expect(received[0]!.url).toBe(url);
  expect(received[0]!.method).toBe('PUT');
  expect(received[0]!.headers.get('x-test')).toBe('carried');
  abort.abort();
  expect(received[0]!.signal.aborted).toBe(true);
});

test.each([
  ['invalid', 400],
  ['4', 413],
] as const)(
  'refuses Content-Length %s before entering a workspace mount',
  async (length, status) => {
    const { handler, received } = held('api-key', 3);
    const response = await handler(
      new Request('https://example.test/adapter', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'content-length': length },
        body: 'x',
      }),
    );
    expect(response.status).toBe(status);
    expect(received).toEqual([]);
  },
);

test('an oversized streamed upload cancels the source before entering the workspace mount', async () => {
  const { handler, received } = held('api-key', 3);
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        controller.enqueue(new Uint8Array([0, 255]));
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const response = await handler(
    new Request('https://example.test/adapter', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body,
    }),
  );
  await response.body?.cancel();
  expect(response.status).toBe(413);
  expect(cancelled).toBe(true);
  expect(received).toEqual([]);
});

test('disconnecting during an upload cancels a pending read without entering the mount', async () => {
  const { handler, received } = held();
  const abort = new AbortController();
  const reading = Promise.withResolvers<void>();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      pull() {
        reading.resolve();
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const response = handler(
    new Request('https://example.test/adapter', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body,
      signal: abort.signal,
    }),
  );
  await reading.promise;
  abort.abort();
  const aborted = await response;
  expect(aborted.status).toBe(400);
  expect(cancelled).toBe(true);
  expect(received).toEqual([]);
});

test('public mounts retain their own body policy', async () => {
  const handler = createOperationHandler({
    host: {},
    operations: [],
    maxRequestBodyBytes: 1,
    authenticate: async () => ({ method: 'api-key', principal: principal() }),
    mounts: [
      {
        pathPrefix: '/public',
        publicPaths: ['/public'],
        fetch: async (request) => new Response(request.body),
      },
    ],
  });
  const response = await handler(
    new Request('https://example.test/public', { method: 'POST', body: 'public' }),
  );
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('public');
});

test("an unchanged caller's failure stays a failure, not a refusal", async () => {
  const request = new Request('http://localhost/adapter', { method: 'POST', body: 'x' });
  const failed = answerWithinWorkspace(
    request,
    async () => true,
    async () => {
      throw new Error('the adapter broke');
    },
  );
  const failure = await failed.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toEqual(new Error('the adapter broke'));
});

test('a caller with no credential is refused without its body being read', async () => {
  const { caller, handler } = held();
  caller.value = undefined;
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>(
    { pull: () => void (pulled += 1) },
    {
      highWaterMark: 0,
    },
  );
  const response = await handler(new Request('http://localhost/jsonrpc', { method: 'POST', body }));
  expect(response.status).toBe(401);
  expect(pulled).toBe(0);
});

test('a buffered private frame is discarded when membership is removed before release', async () => {
  let current = true;
  let source: ReadableStreamDefaultController<Uint8Array> | undefined;
  const response = await guardWorkspaceResponse(
    new Response(
      new ReadableStream<Uint8Array>({
        start: (controller) => {
          source = controller;
        },
      }),
    ),
    async () => current,
  );
  const pending = response.text();
  current = false;
  source!.enqueue(new TextEncoder().encode('PRIVATE-FRAME-MUST-NOT-LEAK'));
  expect(await pending).toBe('');
});

test('authority loss after a handler settles refuses the response body', async () => {
  const response = await guardWorkspaceResponse(new Response('PRIVATE-RESULT'), async () => false);
  expect(response.status).toBe(403);
  expect(await response.text()).not.toContain('PRIVATE-RESULT');
});

test('a permitted buffered response preserves chunks and closes at end of stream', async () => {
  const response = await guardWorkspaceResponse(
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('PRIVATE-'));
          controller.enqueue(new TextEncoder().encode('RESULT'));
          controller.close();
        },
      }),
    ),
    async () => true,
  );

  expect(await response.text()).toBe('PRIVATE-RESULT');
});

test('a response without a body remains unchanged after revalidation', async () => {
  const response = await guardWorkspaceResponse(
    new Response(null, { status: 204 }),
    async () => true,
  );

  expect(response.status).toBe(204);
  expect(response.body).toBeNull();
});

test('cancelling a guarded response forwards the reason to its source stream', async () => {
  const cancellation = Promise.withResolvers<unknown>();
  const response = await guardWorkspaceResponse(
    new Response(
      new ReadableStream<Uint8Array>({
        cancel(reason) {
          cancellation.resolve(reason);
        },
      }),
    ),
    async () => true,
  );
  const reason = { cause: 'client disconnected' };

  await response.body?.cancel(reason);

  expect(await cancellation.promise).toBe(reason);
});
