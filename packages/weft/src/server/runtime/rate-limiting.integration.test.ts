import { bunServerHost } from '@lostgradient/weft/bun';
import { afterEach, describe, expect, it } from 'bun:test';

import type { AuthAuditEvent } from '../../embedded/backchannel/src/index.ts';
import { signJWT } from '../../embedded/backchannel/src/internals.ts';
import { MemoryStorage } from '../../embedded/storage/src/index.ts';
import { Engine } from '../../core/engine.ts';
import { workflow, type WorkflowContext } from '../../core/types.ts';
import { serve, type WeftServer } from '../index.ts';
import { gateRequest } from './request-gate.ts';
import { minimalServerContext } from './server-context.test-support.ts';

const TEST_JWT_SECRET = 'rate-limit-test-secret-must-be-long-enough!';

const echoWorkflow = workflow({ name: 'echo' }).execute(async function* (
  _ctx: WorkflowContext,
  input: unknown,
) {
  return input;
});

const TEST_API_KEY = 'weft_key_ratelimit_test';

function createEngine(): Engine {
  const storage = new MemoryStorage();
  const engine = new Engine({ storage });
  engine.register(echoWorkflow);
  return engine;
}

describe('serve() with rate limiting', () => {
  let engine: Engine;
  let server: WeftServer;

  afterEach(async () => {
    await server?.stop();
    engine?.[Symbol.dispose]();
  });

  it('rate-limits a flood from one authenticated principal with 429 + Retry-After', async () => {
    engine = createEngine();
    server = serve({
      host: bunServerHost,
      engine,
      port: 0,
      auth: { apiKeys: [TEST_API_KEY], defaultApiKeyScopes: ['workflows:read'] },
      rateLimit: { maxRequests: 3, windowMs: 60_000 },
    });

    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) {
      const response = await fetch(`${server.url}/v1/workflows`, {
        headers: { 'X-API-Key': TEST_API_KEY },
      });
      statuses.push(response.status);
      await response.body?.cancel();
    }

    const limited = statuses.filter((status) => status === 429);
    // 3 allowed within the window, the remaining 5 throttled.
    expect(limited.length).toBe(5);

    const flooded = await fetch(`${server.url}/v1/workflows`, {
      headers: { 'X-API-Key': TEST_API_KEY },
    });
    expect(flooded.status).toBe(429);
    expect(flooded.headers.get('Retry-After')).not.toBeNull();
    expect(flooded.headers.get('X-RateLimit-Limit')).toBe('3');
    const body = (await flooded.json()) as { error: string };
    expect(body.error).toBe('Too Many Requests');
  });

  it('answers a throttle in the RateLimited shape: data.retryAfterSeconds matches Retry-After', async () => {
    engine = createEngine();
    server = serve({
      host: bunServerHost,
      engine,
      port: 0,
      auth: { apiKeys: [TEST_API_KEY], defaultApiKeyScopes: ['workflows:read'] },
      rateLimit: { maxRequests: 1, windowMs: 60_000 },
    });

    const allowed = await fetch(`${server.url}/v1/workflows`, {
      headers: { 'X-API-Key': TEST_API_KEY },
    });
    await allowed.body?.cancel();
    const throttled = await fetch(`${server.url}/v1/workflows`, {
      headers: { 'X-API-Key': TEST_API_KEY },
    });

    expect(throttled.status).toBe(429);
    expect(throttled.headers.get('Content-Type')).toBe('application/json');
    expect(throttled.headers.get('X-RateLimit-Remaining')).toBe('0');
    const retryAfterHeader = Number(throttled.headers.get('Retry-After'));
    const body = (await throttled.json()) as {
      error: string;
      data?: { retryAfterSeconds?: number };
    };
    expect(body.error).toBe('Too Many Requests');
    expect(body.data?.retryAfterSeconds).toBeGreaterThan(0);
    expect(Math.ceil(body.data?.retryAfterSeconds ?? Number.NaN)).toBe(retryAfterHeader);
  });

  it('exempts public paths (health) from rate limiting when auth is configured', async () => {
    engine = createEngine();
    server = serve({
      host: bunServerHost,
      engine,
      port: 0,
      auth: { apiKeys: [TEST_API_KEY], defaultApiKeyScopes: ['workflows:read'] },
      rateLimit: { maxRequests: 1, windowMs: 60_000 },
    });

    // Far more health probes than the budget — none should be throttled.
    for (let i = 0; i < 5; i++) {
      const response = await fetch(`${server.url}/v1/health`);
      expect(response.status).not.toBe(429);
      await response.body?.cancel();
    }
  });

  it('exempts public paths (health) from rate limiting even without auth configured', async () => {
    engine = createEngine();
    server = serve({
      host: bunServerHost,
      engine,
      port: 0,
      // No auth — rate limiter must still exempt public paths independently.
      rateLimit: { maxRequests: 1, windowMs: 60_000 },
    });

    // Far more health probes than the budget — none should be throttled.
    for (let i = 0; i < 5; i++) {
      const response = await fetch(`${server.url}/v1/health`);
      expect(response.status).not.toBe(429);
      await response.body?.cancel();
    }
  });

  it('does not rate-limit when rateLimit is omitted', async () => {
    engine = createEngine();
    server = serve({
      host: bunServerHost,
      engine,
      port: 0,
      auth: { apiKeys: [TEST_API_KEY], defaultApiKeyScopes: ['workflows:read'] },
    });

    for (let i = 0; i < 10; i++) {
      const response = await fetch(`${server.url}/v1/workflows`, {
        headers: { 'X-API-Key': TEST_API_KEY },
      });
      expect(response.status).not.toBe(429);
      await response.body?.cancel();
    }
  });

  it('rejects an invalid rateLimit config before binding', () => {
    engine = createEngine();
    expect(() =>
      serve({
        host: bunServerHost,
        engine,
        port: 0,
        rateLimit: { maxRequests: 0, windowMs: 1_000 },
      }),
    ).toThrow();
    // No server was created; stub the afterEach handle so cleanup is a no-op.
    server = { stop: async () => {} } as WeftServer;
  });

  it('rate-limits JWT-authenticated requests by subject (not by IP)', async () => {
    engine = createEngine();
    server = serve({
      host: bunServerHost,
      engine,
      port: 0,
      auth: { jwt: { secret: TEST_JWT_SECRET } },
      rateLimit: { maxRequests: 3, windowMs: 60_000 },
    });

    const tokenForSubjectA = await signJWT({ sub: 'user-A' }, TEST_JWT_SECRET, 'HS256');
    const tokenForSubjectB = await signJWT({ sub: 'user-B' }, TEST_JWT_SECRET, 'HS256');

    const statusesA: number[] = [];
    const statusesB: number[] = [];

    // Flood 6 requests for subject A — first 3 allowed, rest throttled.
    for (let i = 0; i < 6; i++) {
      const response = await fetch(`${server.url}/v1/workflows`, {
        headers: { Authorization: `Bearer ${tokenForSubjectA}` },
      });
      statusesA.push(response.status);
      await response.body?.cancel();
    }
    // Subject B should have its own independent budget (3 allowed).
    for (let i = 0; i < 3; i++) {
      const response = await fetch(`${server.url}/v1/workflows`, {
        headers: { Authorization: `Bearer ${tokenForSubjectB}` },
      });
      statusesB.push(response.status);
      await response.body?.cancel();
    }

    expect(statusesA.filter((s) => s === 429).length).toBe(3); // 6 - 3 allowed = 3 throttled
    expect(statusesB.every((s) => s !== 429)).toBe(true); // B has its own budget
  });

  it('rate-limits credential-stuffing floods (failed-auth requests) by IP', async () => {
    engine = createEngine();
    server = serve({
      host: bunServerHost,
      engine,
      port: 0,
      auth: { apiKeys: [TEST_API_KEY], defaultApiKeyScopes: ['workflows:read'] },
      rateLimit: { maxRequests: 2, windowMs: 60_000 },
    });

    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const response = await fetch(`${server.url}/v1/workflows`, {
        headers: { 'X-API-Key': 'wrong-key' },
      });
      statuses.push(response.status);
      await response.body?.cancel();
    }

    // The first two failed-auth requests consume the window budget (returned as
    // 401 while the budget remains). Once the budget is exhausted, subsequent
    // requests from the same IP are shed with 429.
    const rejected = statuses.filter((status) => status === 401);
    const throttled = statuses.filter((status) => status === 429);
    expect(rejected.length).toBe(2);
    expect(throttled.length).toBe(4);
  });
});

describe('request rate-limit keying', () => {
  it('uses the shared unidentified bucket when no subject or client address exists', async () => {
    const checkedKeys: string[] = [];
    const context = {
      ...minimalServerContext(),
      rateLimiter: {
        check: (key: string) => {
          checkedKeys.push(key);
          return { allowed: true, limit: 1, remaining: 0, retryAfterSeconds: 60 };
        },
        dispose: () => {},
      },
    };
    // The request gate only consults requestIP; the remaining Bun server methods are inert here.
    const server = { requestIP: () => null } as unknown as ReturnType<typeof Bun.serve>;

    const result = await gateRequest(server, context, new Request('http://localhost/v1/workflows'));

    expect(result.response).toBeNull();
    expect(checkedKeys).toEqual(['unidentified']);
  });
});

describe('serve() auth audit trail', () => {
  let engine: Engine;
  let server: WeftServer;

  afterEach(async () => {
    await server?.stop();
    engine?.[Symbol.dispose]();
  });

  it('emits structured success and failure audit events through the pipeline', async () => {
    engine = createEngine();
    const events: AuthAuditEvent[] = [];

    server = serve({
      host: bunServerHost,
      engine,
      port: 0,
      auth: {
        apiKeys: [TEST_API_KEY],
        defaultApiKeyScopes: ['workflows:read'],
        auditSink: (event) => events.push(event),
      },
    });

    // Success.
    const ok = await fetch(`${server.url}/v1/workflows`, {
      headers: { 'X-API-Key': TEST_API_KEY },
    });
    await ok.body?.cancel();

    // Failure.
    const bad = await fetch(`${server.url}/v1/workflows`, {
      headers: { 'X-API-Key': 'wrong-key' },
    });
    await bad.body?.cancel();

    const success = events.find((event) => event.outcome === 'success');
    const failure = events.find((event) => event.outcome === 'failure');

    expect(success).toBeDefined();
    expect(success!.method).toBe('api-key');
    expect(success!.subject).toBe('api-key-caller');

    expect(failure).toBeDefined();
    expect(failure!.reason).toBe('No valid credentials provided');

    // No event may carry a raw credential.
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(TEST_API_KEY);
    expect(serialized).not.toContain('wrong-key');
  });

  it('does not audit public-path bypasses', async () => {
    engine = createEngine();
    const events: AuthAuditEvent[] = [];

    server = serve({
      host: bunServerHost,
      engine,
      port: 0,
      auth: {
        apiKeys: [TEST_API_KEY],
        defaultApiKeyScopes: ['workflows:read'],
        auditSink: (event) => events.push(event),
      },
    });

    const health = await fetch(`${server.url}/v1/health`);
    await health.body?.cancel();

    expect(events.some((event) => event.path === '/v1/health')).toBe(false);
  });
});
