import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';

import type {
  CatalogFetch,
  ClientRestOperationBinding,
} from '../embedded/backchannel/src/client/index.ts';
import { rejectionOf } from '../../test-support/embedded/testing/src/helpers/promise-outcome.ts';
import { httpClientCatalogTransport, httpClientOperationTransport } from './http-operations.ts';
import { HttpClientError } from './http-request.ts';

const binding: ClientRestOperationBinding = {
  method: 'POST',
  path: '/things/:identifier',
  inputSources: {
    id: { kind: 'path', pathParam: 'identifier' },
    filter: { kind: 'query', queryParam: 'filter' },
    trace: { kind: 'header', headerName: 'x-trace-id' },
    value: { kind: 'body-field', bodyField: 'value' },
  },
  success: { kind: 'empty', status: 204 },
};

afterEach(() => {
  mock.restore();
});

describe('generated REST operation transport', () => {
  it('projects path, query, header, JSON body, and 204 response metadata', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const fetchImplementation: typeof fetch = Object.assign(
      async (...arguments_: Parameters<typeof fetch>) => {
        const [input, init] = arguments_;
        capturedUrl = input instanceof Request ? input.url : input.toString();
        capturedInit = init;
        return new Response(null, { status: 204 });
      },
      { preconnect: fetch.preconnect },
    );
    spyOn(globalThis, 'fetch').mockImplementation(fetchImplementation);
    const transport = httpClientOperationTransport(
      'https://weft.example',
      { authorization: 'Bearer token' },
      { 'weft.test.metadata': binding },
    );

    expect(
      await transport('weft.test.metadata', {
        id: 'path/with space',
        filter: 'waiting',
        trace: 'trace-1',
        value: { ok: true },
      }),
    ).toBeUndefined();

    expect(capturedUrl).toBe('https://weft.example/v1/things/path%2Fwith%20space?filter=waiting');
    expect(capturedInit?.method).toBe('POST');
    const headers = new Headers(capturedInit?.headers);
    expect(headers.get('authorization')).toBe('Bearer token');
    expect(headers.get('x-trace-id')).toBe('trace-1');
    expect(headers.get('content-type')).toBe('application/json');
    expect(capturedInit?.body).toBe(JSON.stringify({ value: { ok: true } }));
  });

  it('preserves HttpClientError shaping for REST metadata calls', async () => {
    spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ error: 'denied' }, { status: 403, statusText: 'Forbidden' }),
    );
    const transport = httpClientOperationTransport(
      'https://weft.example',
      {},
      {
        'weft.test.metadata': binding,
      },
    );

    const caught = await transport('weft.test.metadata', {
      id: 'item',
      trace: 'trace-1',
      value: null,
    }).catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(HttpClientError);
    if (!(caught instanceof HttpClientError)) throw new Error('unreachable');
    expect(caught.status).toBe(403);
    expect(caught.message).toBe('denied');
  });

  it('rejects object query values instead of sending ambiguous stringification', async () => {
    const transport = httpClientOperationTransport(
      'https://weft.example',
      {},
      { 'weft.test.metadata': binding },
    );

    const caught = await transport('weft.test.metadata', {
      id: 'item',
      filter: { unsupported: true },
      value: null,
    }).catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(HttpClientError);
    if (!(caught instanceof HttpClientError)) throw new Error('unreachable');
    expect(caught.status).toBe(400);
    expect(caught.message).toContain('requires a string, number, or boolean "filter" field');
  });

  it('sends a REST call through its own fetch and signal, not the global one', async () => {
    const globalFetch = spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null));
    const controller = new AbortController();
    const seen: Array<{ url: string; signal: AbortSignal | null | undefined }> = [];
    const callFetch: CatalogFetch = async (input, init) => {
      seen.push({
        url: input instanceof Request ? input.url : input.toString(),
        signal: init?.signal,
      });
      return new Response(null, { status: 204 });
    };
    const transport = httpClientOperationTransport(
      'https://weft.example',
      {},
      { 'weft.test.metadata': binding },
    );

    await transport(
      'weft.test.metadata',
      { id: 'item', filter: 'waiting', value: 1 },
      { signal: controller.signal, fetch: callFetch },
    );

    expect(globalFetch).not.toHaveBeenCalled();
    expect(seen).toEqual([
      { url: 'https://weft.example/v1/things/item?filter=waiting', signal: controller.signal },
    ]);
  });

  it('sends a JSON-RPC call through its own fetch and signal, not the global one', async () => {
    const globalFetch = spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null));
    const controller = new AbortController();
    const seen: Array<{ url: string; signal: AbortSignal | null | undefined }> = [];
    const callFetch: CatalogFetch = async (input, init) => {
      seen.push({
        url: input instanceof Request ? input.url : input.toString(),
        signal: init?.signal,
      });
      return Response.json({ jsonrpc: '2.0', id: 'weft.test.catalog', result: { ok: true } });
    };

    const result = await httpClientCatalogTransport('https://weft.example/v1', {})(
      'weft.test.catalog',
      {},
      { signal: controller.signal, fetch: callFetch },
    );

    expect(result).toEqual({ ok: true });
    expect(globalFetch).not.toHaveBeenCalled();
    expect(seen).toEqual([{ url: 'https://weft.example/v1/jsonrpc', signal: controller.signal }]);
  });

  it('surfaces retryable and remediation from a JSON-RPC fault envelope', async () => {
    const callFetch: CatalogFetch = async () =>
      Response.json({
        jsonrpc: '2.0',
        id: 'weft.test.catalog',
        error: {
          code: -32027,
          message: 'slow down',
          data: {
            retryAfterSeconds: 2,
            weftCode: 'RateLimited',
            httpStatus: 429,
            retryable: true,
            remediation: 'Wait two seconds, then send the same request.',
          },
        },
      });

    expect(
      await rejectionOf(
        httpClientCatalogTransport('https://weft.example', {})(
          'weft.test.catalog',
          {},
          {
            fetch: callFetch,
          },
        ),
      ),
    ).toMatchObject({
      status: 429,
      faultCode: 'RateLimited',
      retryable: true,
      remediation: 'Wait two seconds, then send the same request.',
    });
  });

  it('rejects malformed catalog responses as HttpClientError', async () => {
    spyOn(globalThis, 'fetch').mockResolvedValue(new Response('not json', { status: 502 }));

    expect(
      await rejectionOf(
        httpClientCatalogTransport('https://weft.example', {})('weft.test.catalog', {}),
      ),
    ).toMatchObject({
      status: 502,
      message: 'HTTP 502 from https://weft.example/jsonrpc',
    });
  });

  it('rejects non-object input and missing path fields before sending a request', async () => {
    const transport = httpClientOperationTransport(
      'https://weft.example',
      {},
      { 'weft.test.metadata': binding },
    );

    expect(await rejectionOf(transport('weft.test.metadata', null))).toMatchObject({
      status: 400,
      message: 'Operation weft.test.metadata input must be an object.',
    });
    expect(await rejectionOf(transport('weft.test.metadata', { value: null }))).toMatchObject({
      status: 400,
      message: 'Operation weft.test.metadata requires a non-empty string "id" field.',
    });
  });

  it('projects repeating query parameters and a direct JSON body', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const fetchImplementation: typeof fetch = Object.assign(
      async (...arguments_: Parameters<typeof fetch>) => {
        const [input, init] = arguments_;
        capturedUrl = input instanceof Request ? input.url : input.toString();
        capturedInit = init;
        return Response.json({ ok: true });
      },
      { preconnect: fetch.preconnect },
    );
    spyOn(globalThis, 'fetch').mockImplementation(fetchImplementation);
    const directBodyBinding: ClientRestOperationBinding = {
      method: 'POST',
      path: '/search',
      inputSources: {
        tags: { kind: 'query', queryParam: 'tag', repeating: true },
        payload: { kind: 'body', mediaType: 'application/json' },
      },
      success: { kind: 'json', status: 200 },
    };
    const transport = httpClientOperationTransport(
      'https://weft.example',
      {},
      { 'weft.test.search': directBodyBinding },
    );

    expect(
      await transport('weft.test.search', {
        tags: ['one', 2, true],
        payload: { query: 'value' },
      }),
    ).toEqual({ ok: true });

    expect(capturedUrl).toBe('https://weft.example/v1/search?tag=one&tag=2&tag=true');
    expect(new Headers(capturedInit?.headers).get('content-type')).toBe('application/json');
    expect(capturedInit?.body).toBe(JSON.stringify({ query: 'value' }));
  });
});
