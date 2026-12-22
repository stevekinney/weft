import assert from 'node:assert/strict';
import { once } from 'node:events';
import { IncomingMessage, request as httpRequest, type RequestOptions } from 'node:http';
import { request } from 'node:https';
import { Socket } from 'node:net';
import { test } from 'node:test';

import { WebSocket as WebSocketClient } from 'ws';

import { hostContract } from './host-contract.ts';
import { serve } from './index.ts';
import { requestFromIncoming } from './request.ts';

hostContract('Node host', serve);

void test('Node host gives exact and parameter routes precedence over wildcards', async () => {
  const host = serve({
    port: 0,
    fetch: () => new Response('fallback'),
    routes: {
      '/reports/*': () => new Response('wildcard'),
      '/reports/private/*': () => new Response('private wildcard'),
      '/reports/:id': (request) => new Response(`parameter:${request.params['id']}`),
      '/reports/top': new Response('exact'),
      '/:tenant/foo': () => new Response('parameter-first'),
      '/bar/:id': () => new Response('static-first'),
      '/thing': { POST: new Response('exact post') },
      '/:single': () => new Response('parameter fallback'),
      '/uploads': { POST: new Response('created', { status: 201 }) },
    },
  });
  try {
    await host.ready;
    const exact = await fetch(new URL('/reports/top', host.url));
    assert.equal(await exact.text(), 'exact');
    const parameter = await fetch(new URL('/reports/Q%201', host.url));
    assert.equal(await parameter.text(), 'parameter:Q 1');
    const wildcard = await fetch(new URL('/reports/with/slash', host.url));
    assert.equal(await wildcard.text(), 'wildcard');
    const privateWildcard = await fetch(new URL('/reports/private/with/slash', host.url));
    assert.equal(await privateWildcard.text(), 'private wildcard');
    const mixedParameter = await fetch(new URL('/bar/foo', host.url));
    assert.equal(await mixedParameter.text(), 'static-first');
    for (const method of ['GET', 'PUT']) {
      const methodFallback = await fetch(new URL('/thing', host.url), { method });
      assert.equal(await methodFallback.text(), 'parameter fallback');
    }
    const exactPost = await fetch(new URL('/thing', host.url), { method: 'POST' });
    assert.equal(await exactPost.text(), 'exact post');
    const created = await fetch(new URL('/uploads', host.url), { method: 'POST' });
    assert.equal(created.status, 201);
    const fallback = await fetch(new URL('/uploads/extra', host.url));
    assert.equal(await fallback.text(), 'fallback');
  } finally {
    host.stop(true);
  }
});

void test('Node host aborts the Fetch request when its client disconnects', async () => {
  const aborted = Promise.withResolvers<void>();
  const host = serve({
    port: 0,
    fetch: (request) => {
      request.signal.addEventListener('abort', () => aborted.resolve(), { once: true });
      return new Response(new ReadableStream(), {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  try {
    await host.ready;
    const controller = new AbortController();
    const response = await fetch(host.url, { signal: controller.signal });
    assert.equal(response.status, 200);
    controller.abort();
    await aborted.promise;
  } finally {
    host.stop(true);
  }
});

void test('Node host cancels a streamed response when its client disconnects', async () => {
  const cancelled = Promise.withResolvers<unknown>();
  const host = serve({
    port: 0,
    fetch: () =>
      new Response(
        new ReadableStream({
          cancel(reason) {
            cancelled.resolve(reason);
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  });
  try {
    await host.ready;
    const controller = new AbortController();
    const response = await fetch(host.url, { signal: controller.signal });
    assert.equal(response.status, 200);
    controller.abort();
    await cancelled.promise;
  } finally {
    host.stop(true);
  }
});

void test('Node host fast stop closes an active SSE response and cancels its source', async () => {
  const cancelled = Promise.withResolvers<unknown>();
  const host = serve({
    port: 0,
    fetch: () =>
      new Response(
        new ReadableStream({
          cancel(reason) {
            cancelled.resolve(reason);
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  });
  try {
    await host.ready;
    const response = await fetch(host.url);
    assert.equal(response.status, 200);
    const body = response.body;
    if (body === null) throw new Error('expected SSE response body');
    const closed = body.getReader().read();
    host.stop(true);
    await cancelled.promise;
    // Clients may surface a forced socket close as either EOF or ECONNRESET;
    // awaiting either outcome proves the active response did not remain open.
    await closed.catch(() => undefined);
  } finally {
    host.stop(true);
  }
});

const certificate = `-----BEGIN CERTIFICATE-----
MIIDCTCCAfGgAwIBAgIUOeqL3GYucCk2iEe3Fno8/vu093QwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJMTI3LjAuMC4xMB4XDTI2MTEyNjEwNTk1MVoXDTI2MTEy
NzEwNTk1MVowFDESMBAGA1UEAwwJMTI3LjAuMC4xMIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAmpdYotPjNigsJGsyFXOmNz9XoLhXhpezLH5037o4R9+7
s57ey+cG+9ab8HyCOVA9i5GBrTjPe9I6OGyGBgg5l8l8wnNtIQHwn7NPEhVDNXMF
MCYap1uAQTUaxKewibli3XuOjLIn/3ztxDuoH9lnG9rFkLmz+GoWR+CCOoES2kmH
Ivko27l8uQIp5XE2LRrs9OD8fLNfuGMlpC9Ug0o8Oz4nbmUsRIVzFJ9uzaQekFcQ
JoOxDZ/R7fJSSCC4jH1rPqRR9P1v80uN24rWKtbkAALCKMI0H8oYi/cCmC9FmWlb
0WlC4FeZcenGpzXR4EIQv5raOpiy1Je4ybiEtIqzPQIDAQABo1MwUTAdBgNVHQ4E
FgQU+X5JjLH71kUwyXnrWHanS288OS4wHwYDVR0jBBgwFoAU+X5JjLH71kUwyXnr
WHanS288OS4wDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOCAQEAQZeL
jt8MqWO26/Mgr7dKq9p7Y0KHTY9NEsdK0PsnOTk8yjWX3G/u20NZPQk+o8whsjai
GHCHR/UP8EpHLN24PGIU2ucJF8QK20up7dgo1w/f11fsfd4ZBTD75iLC5nC3fkxi
ds1Xay2D7sTCPSyDWZ9Z6DuCGWW2xULfxPTpq4xRCjPWzl4gcTCSWNAtJ6wP36T2
tQ/gmTX1N9AgMPBGyRLsO66N7vaJjmWnE3l20cUh+dKSqDxX5znX9raGYJIiRdfF
oAZfcF/Fij9Gujmq5lrofZHWehMi6dIo6mkzSzp++Ue/QZbvJZJ28GHM0EIqYf2D
e13cSlnStnn9ASuNkg==
-----END CERTIFICATE-----`;

const privateKey = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCal1ii0+M2KCwk
azIVc6Y3P1eguFeGl7MsfnTfujhH37uznt7L5wb71pvwfII5UD2LkYGtOM970jo4
bIYGCDmXyXzCc20hAfCfs08SFUM1cwUwJhqnW4BBNRrEp7CJuWLde46Msif/fO3E
O6gf2Wcb2sWQubP4ahZH4II6gRLaSYci+SjbuXy5AinlcTYtGuz04Px8s1+4YyWk
L1SDSjw7PiduZSxEhXMUn27NpB6QVxAmg7ENn9Ht8lJIILiMfWs+pFH0/W/zS43b
itYq1uQAAsIowjQfyhiL9wKYL0WZaVvRaULgV5lx6canNdHgQhC/mto6mLLUl7jJ
uIS0irM9AgMBAAECggEAAtvSNkfPyrRJRXuIx6lfUf2exU75w16yLM9b1VIWvb5P
GyrqOMzZYRyei2U206nk5Kjr3ap2xikX8+vB0+iHOoQHbBS0i5wDEv9YWRL0+4Il
S7bwq3AyoEIQo1rsfBqzAtOvMHF2i6/Un8Cj3I7phec9dW5ee+hn6BIocyRO5Ao/
q+bIcr8tU84qvL8thQ8qKr6U2bO10zA3WvfwL0Vx4OvAaPrloJzD89E4vRwSn+GL
C/edVyFVhNzUr5O6XWVwpYfyvsR/DX8/sJYIzHgeCjZJqsyQnR2xT3sF4oY1KlR7
6kZN2WGKdo/yt6rpbErIAGGzke2tLCMazDrm3htCGwKBgQDSBOAaIZuvL6IJkxPB
AI8TPRvqR8XuDbfM2371LgNzU2dEL/FWbp8zav7eqhjpPcThSDE4Bg17FpzpGjPH
UC07H3nqPZLuPvn3LmcSdTBmjoTlC88ihEdlEK3NW2SodrOLkKQViejJR5Iw7Cfi
K1DnUCK2QEze+IO8iSBhqiG4WwKBgQC8b9tYIEmDeugnphjKhxYfJmgFiTLqKE4p
BrBXDPEzlpyfHOKbcn33t+mTjeZki0ufoBl1N8Kz1D0xU4XplWmiF08Ejsk+LD0P
GJd2ixqAE91pSzQ2SFLOx35ntqgUGOCPAplBbfeJ3VJ6KSVSi2P4qxSH2FG4kJYU
bonrx2ZWRwKBgQCKEQJyq1150cqomLQH0aI9d5L+dai9Uu9eEX5pGJLUIiRlQ09Z
DuhCGTjskM5Hp3/iyl7xAamjHb6Rz9PyV9ckYxD22Pva/DPAOBUyoS/sfA0JtrW5
b1SwMELSGh8WUNLAEZqNPlh22kJVPysJGIjbSGdJgQQIIUAZldxf2ETKuQKBgEy8
QFZiz4z7QA7lVLMkz51fxnx6ooE4aJvMXYMVgiO/8YfZ+23R8fouqq+r2WaYUvNt
/u/9BQy2ITU1DhNRBPM9CrCQdOMcoMDFAukDPIdrj36RYXG5gf8yvgb+GvQULV4P
cNl0Lpm1xyB4IPq8SLm68WFgdeby+irX2NJrIQGBAoGAbtOrJGsIul/izaTvDrNF
VwzEaYPsZ1LxjOKdb9hFJpNezWf3GKuq8LD5X4vJU9eCy8aNCpJ3sYtTrWkVyVJ0
a1StCpd9x5Iiz3OUEpNDRoPTfHg/mo1B3cMrJ/dj2eDpxLrKd+G3u51FBJ/QyudC
mEvPyJg55MNiZ/V46LQvxKQ=
-----END PRIVATE KEY-----`;

void test('Node host sends HTTPS Request URLs to fetch handlers', async () => {
  let seen = '';
  const host = serve({
    port: 0,
    tls: { cert: certificate, key: privateKey },
    fetch(request) {
      seen = request.url;
      return new Response('secure');
    },
  });
  try {
    await host.ready;
    await new Promise<void>((resolve, reject) => {
      const client = request(host.url, { rejectUnauthorized: false }, (response) => {
        response.resume();
        response.once('end', resolve);
      });
      client.once('error', reject);
      client.end();
    });
    assert.equal(new URL(seen).protocol, 'https:');
  } finally {
    host.stop(true);
  }
});

void test('Node host enforces configured client certificates', async () => {
  const host = serve({
    port: 0,
    tls: {
      cert: certificate,
      key: privateKey,
      ca: certificate,
      requestCert: true,
      rejectUnauthorized: true,
    },
    fetch: () => new Response('secure'),
  });
  try {
    await host.ready;
    await new Promise<void>((resolve, reject) => {
      const client = request(host.url, { rejectUnauthorized: false });
      client.once('response', () => reject(new Error('expected client certificate rejection')));
      client.once('error', resolve);
      client.end();
    });
  } finally {
    host.stop(true);
  }
});

function nativeResponse(
  url: URL,
  options: RequestOptions = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const client = httpRequest(url, options, (response) => {
      response.setEncoding('utf8');
      let body = '';
      response.on('data', (chunk: string) => {
        body += chunk;
      });
      response.once('end', () => resolve({ status: response.statusCode ?? 0, body }));
      response.once('error', reject);
    });
    client.once('upgrade', (response, socket) => {
      socket.destroy();
      resolve({ status: response.statusCode ?? 0, body: '' });
    });
    client.once('error', reject);
    client.end();
  });
}

const upgradeHeaders = {
  connection: 'Upgrade',
  upgrade: 'websocket',
  'sec-websocket-version': '13',
  'sec-websocket-key': Buffer.from('node-host-tests!').toString('base64'),
};

for (const upgrade of [false, true]) {
  for (const invalid of [
    { name: 'an invalid URL host', options: { headers: { host: '[' } } },
    { name: 'a method Fetch cannot represent', options: { method: 'TRACE' } },
  ]) {
    void test(`Node host rejects ${upgrade ? 'upgrade' : 'HTTP'} conversion of ${invalid.name} before application dispatch`, async () => {
      let calls = 0;
      const host = serve({
        port: 0,
        fetch: () => {
          calls += 1;
          return new Response('healthy');
        },
      });
      try {
        await host.ready;
        const response = await nativeResponse(host.url, {
          ...invalid.options,
          headers: { ...(upgrade ? upgradeHeaders : {}), ...invalid.options.headers },
        });
        assert.equal(response.status, 400);
        assert.equal(response.body, 'Bad request');
        assert.equal(calls, 0);
        const healthy = await nativeResponse(host.url);
        assert.deepEqual(healthy, { status: 200, body: 'healthy' });
        assert.equal(calls, 1);
      } finally {
        host.stop(true);
      }
    });
  }
}

for (const asynchronous of [false, true]) {
  void test(`Node host contains ${asynchronous ? 'rejected' : 'thrown'} upgrade handlers and releases pending state`, async () => {
    let failed: Request | undefined;
    const host = serve({
      port: 0,
      fetch: (request): Response | Promise<Response> | undefined => {
        if (new URL(request.url).pathname === '/failure') {
          failed = request;
          assert.ok(host.requestIP(request));
          const error = new TypeError('application detail must remain private');
          if (asynchronous) return Promise.reject(error);
          throw error;
        }
        if (request.headers.get('upgrade') === 'websocket') {
          return host.upgrade(request, { data: undefined })
            ? undefined
            : new Response('not upgraded');
        }
        return new Response('healthy');
      },
    });
    try {
      await host.ready;
      const response = await nativeResponse(new URL('/failure', host.url), {
        headers: upgradeHeaders,
      });
      assert.deepEqual(response, { status: 500, body: 'Internal server error' });
      assert.ok(failed);
      assert.equal(host.requestIP(failed), undefined);
      assert.equal(host.upgrade(failed, { data: undefined }), false);
      assert.equal(failed.signal.aborted, false);
      assert.deepEqual(await nativeResponse(host.url), { status: 200, body: 'healthy' });
      const upgraded = await nativeResponse(host.url, { headers: upgradeHeaders });
      assert.equal(upgraded.status, 101);
    } finally {
      host.stop(true);
    }
  });
}

void test('Node host keeps application TypeErrors as HTTP 500 and releases completed request state', async () => {
  let failed: Request | undefined;
  const host = serve({
    port: 0,
    fetch: (request) => {
      if (new URL(request.url).pathname === '/failure') {
        failed = request;
        throw new TypeError('application detail must remain private');
      }
      return new Response('healthy');
    },
  });
  try {
    await host.ready;
    assert.deepEqual(await nativeResponse(new URL('/failure', host.url)), {
      status: 500,
      body: 'Internal server error',
    });
    assert.ok(failed);
    assert.equal(host.requestIP(failed), undefined);
    assert.equal(failed.signal.aborted, false);
    assert.deepEqual(await nativeResponse(host.url), { status: 200, body: 'healthy' });
  } finally {
    host.stop(true);
  }
});

void test('Node host rejects every Fetch-forbidden method before constructing request state', () => {
  for (const method of [
    'CONNECT',
    'connect',
    'Connect',
    'TRACE',
    'trace',
    'Trace',
    'TRACK',
    'track',
    'Track',
  ]) {
    const socket = new Socket();
    const incoming = new IncomingMessage(socket);
    incoming.method = method;
    incoming.url = '/';
    incoming.headers.host = 'localhost';
    const abortedListeners = incoming.listenerCount('aborted');
    const closeListeners = socket.listenerCount('close');
    try {
      assert.throws(() => requestFromIncoming(incoming, 'localhost', 80, false), TypeError);
      assert.equal(incoming.listenerCount('aborted'), abortedListeners);
      assert.equal(socket.listenerCount('close'), closeListeners);
    } finally {
      socket.destroy();
    }
  }
});

for (const asynchronous of [false, true]) {
  void test(`Node host preserves an established upgrade after a ${asynchronous ? 'rejected' : 'thrown'} handler`, async () => {
    let upgraded: Request | undefined;
    const host = serve<undefined>({
      port: 0,
      fetch(request): Response | Promise<Response> | undefined {
        if (request.headers.get('upgrade') !== 'websocket') return new Response('healthy');
        assert.equal(host.upgrade(request, { data: undefined }), true);
        upgraded = request;
        const error = new Error('handler failed after upgrade');
        if (asynchronous) return Promise.reject(error);
        throw error;
      },
      websocket: {
        message(socket, value) {
          socket.send(typeof value === 'string' ? value : Buffer.from(value).toString());
        },
      },
    });
    await host.ready;
    const socket = new WebSocketClient(host.url);
    try {
      await once(socket, 'open');
      assert.ok(upgraded);
      assert.equal(host.requestIP(upgraded), undefined);
      assert.equal(host.upgrade(upgraded, { data: undefined }), false);
      const received = Promise.race([
        once(socket, 'message'),
        once(socket, 'close').then(() => {
          throw new Error('Established socket closed before replying');
        }),
      ]);
      socket.send('still active');
      const [value] = await received;
      assert.equal(String(value), 'still active');
      assert.deepEqual(await nativeResponse(host.url), { status: 200, body: 'healthy' });
    } finally {
      socket.terminate();
      host.stop(true);
    }
  });
}
