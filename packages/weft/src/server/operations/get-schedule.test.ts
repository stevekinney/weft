/**
 * `weft.schedules.get` operation + REST binding — unit tests.
 *
 * Covers:
 * - Happy path returns the schedule summary.
 * - Missing schedule returns 404.
 * - Authenticated principal (api-key) can access the schedule.
 * - Unauthenticated principal returns Unauthorized.
 * - EngineFailure fault shaper returns 500.
 *
 * REST tests inject an authContext with an api-key principal so the
 * `schedules:read` check passes.
 */

import { afterEach, describe, expect, it } from 'bun:test';

import {
  type OperationFault,
  anonymousPrincipal,
  defineOperation,
  principalFromApiKey,
} from '../../embedded/backchannel/src/index.ts';
import {
  createOperationRegistry,
  executeOperation,
} from '../../embedded/backchannel/src/internals.ts';
import { MemoryStorage } from '../../embedded/storage/src/index.ts';
import { Engine } from '../../core/engine.ts';
import { type WorkflowContext, workflow } from '../../core/types.ts';
import { handleRequest } from '../handler.ts';
import { createLiveOperationRegistry } from '../rest-bindings.ts';
import { getScheduleOperation, getScheduleRestBinding } from './get-schedule.ts';

const echoWorkflow = workflow({ name: 'echo' }).execute(async function* (
  _ctx: WorkflowContext,
  input: unknown,
) {
  yield* [];
  return input;
});

function createEngine(): Engine {
  const engine = new Engine({ storage: new MemoryStorage() });
  engine.register(echoWorkflow);
  return engine;
}

/** AuthContext for handleRequest that holds schedules:read, which the schedule reads require. */
function apiKeyAuthContext() {
  return {
    authContext: {
      method: 'api-key' as const,
      principal: principalFromApiKey({ subject: 'test', scopes: ['schedules:read'] }),
    },
  };
}

const registry = createOperationRegistry([getScheduleOperation]);

describe('weft.schedules.get', () => {
  let engine: Engine | undefined;

  afterEach(() => {
    engine?.[Symbol.dispose]();
  });

  it('returns the schedule summary on the happy path (api-key principal)', async () => {
    engine = createEngine();
    await engine.schedule('echo', { payload: 'alpha' }, '0 * * * *', { id: 'schedule-alpha' });

    const response = await handleRequest(
      new Request('http://localhost/v1/schedules/schedule-alpha', { method: 'GET' }),
      engine,
      {
        operationRegistry: registry,
        restBindings: [getScheduleRestBinding],
        ...apiKeyAuthContext(),
      },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    const body = await response.json();
    expect(body.id).toBe('schedule-alpha');
    expect(body.workflowType).toBe('echo');
  });

  it('returns the schedule’s metadata, and none for a schedule created without (COR-2546)', async () => {
    engine = createEngine();
    await engine.schedule('echo', null, '0 * * * *', {
      id: 'owned-schedule',
      metadata: { owner: 'ada' },
    });
    await engine.schedule('echo', null, '0 * * * *', { id: 'plain-schedule' });

    const read = async (scheduleId: string) => {
      const response = await handleRequest(
        new Request(`http://localhost/v1/schedules/${scheduleId}`, { method: 'GET' }),
        engine!,
        {
          operationRegistry: registry,
          restBindings: [getScheduleRestBinding],
          ...apiKeyAuthContext(),
        },
      );
      expect(response.status).toBe(200);
      return (await response.json()) as Record<string, unknown>;
    };

    const owned = await read('owned-schedule');
    const plain = await read('plain-schedule');
    expect(owned['metadata']).toEqual({ owner: 'ada' });
    expect('metadata' in plain).toBe(false);
  });

  it('returns the schedule revision, and a pause moves it (COR-1482)', async () => {
    engine = createEngine();
    await engine.schedule('echo', {}, '0 * * * *', { id: 'revised-schedule' });
    const readRevision = async () => {
      const result = await executeOperation(
        'weft.schedules.get',
        { scheduleId: 'revised-schedule' },
        {
          principal: principalFromApiKey({ subject: 'svc', scopes: ['schedules:read'] }),
          host: engine,
          transport: 'jsonRpcStdio',
          registry: createLiveOperationRegistry(),
        },
      );
      if (!result.ok) throw new Error('expected success');
      return (result.value as { revision: number }).revision;
    };

    expect(await readRevision()).toBe(1);
    await engine.pauseSchedule('revised-schedule');
    expect(await readRevision()).toBe(2);
  });

  it('returns 404 when the schedule does not exist', async () => {
    engine = createEngine();

    const response = await handleRequest(
      new Request('http://localhost/v1/schedules/does-not-exist', { method: 'GET' }),
      engine,
      {
        operationRegistry: registry,
        restBindings: [getScheduleRestBinding],
        ...apiKeyAuthContext(),
      },
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: 'Schedule "does-not-exist" not found',
      data: { resource: 'schedule', identifier: 'does-not-exist' },
      retryable: false,
    });
  });

  it('allows an authenticated principal (api-key) to access the schedule', async () => {
    engine = createEngine();
    await engine.schedule('echo', {}, '0 * * * *', { id: 'apikey-schedule' });

    const liveRegistry = createLiveOperationRegistry();
    const principal = principalFromApiKey({ subject: 'svc', scopes: ['schedules:read'] });

    const result = await executeOperation(
      'weft.schedules.get',
      { scheduleId: 'apikey-schedule' },
      { principal, host: engine, transport: 'jsonRpcStdio', registry: liveRegistry },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.value).toMatchObject({ id: 'apikey-schedule' });
  });

  it('rejects an unauthenticated principal with Unauthorized', async () => {
    engine = createEngine();
    await engine.schedule('echo', {}, '0 * * * *', { id: 'any-schedule' });

    const liveRegistry = createLiveOperationRegistry();
    const result = await executeOperation(
      'weft.schedules.get',
      { scheduleId: 'any-schedule' },
      {
        principal: anonymousPrincipal(),
        host: engine,
        transport: 'jsonRpcStdio',
        registry: liveRegistry,
      },
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected rejection');
    expect(result.fault.code).toBe('Unauthorized');
  });

  it('maps EngineFailure faults to 500 with "Internal server error"', async () => {
    engine = createEngine();

    const failingOperation = defineOperation({
      ...getScheduleOperation,
      invoke: async () => {
        const fault: OperationFault = {
          code: 'EngineFailure',
          message: 'secret internal detail',
          data: {},
        };
        throw fault;
      },
    });

    const response = await handleRequest(
      new Request('http://localhost/v1/schedules/some-schedule', { method: 'GET' }),
      engine,
      {
        operationRegistry: createOperationRegistry([failingOperation]),
        restBindings: [getScheduleRestBinding],
        ...apiKeyAuthContext(),
      },
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Internal server error', retryable: false });
  });

  it('shapes Unauthorized faults as 401', async () => {
    engine = createEngine();

    const unauthorizedOperation = defineOperation({
      ...getScheduleOperation,
      invoke: async () => {
        throw {
          code: 'Unauthorized',
          message: 'missing credentials',
          data: { reason: 'missing credentials' },
        } satisfies OperationFault;
      },
    });

    const response = await handleRequest(
      new Request('http://localhost/v1/schedules/some-schedule', { method: 'GET' }),
      engine,
      {
        operationRegistry: createOperationRegistry([unauthorizedOperation]),
        restBindings: [getScheduleRestBinding],
        ...apiKeyAuthContext(),
      },
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'missing credentials', retryable: false });
  });

  it('uses the fallback HTTP mapper for non-special-cased faults', async () => {
    engine = createEngine();

    const conflictOperation = defineOperation({
      ...getScheduleOperation,
      invoke: async () => {
        throw {
          code: 'Conflict',
          message: 'schedule conflict',
          data: { reason: 'schedule conflict' },
        } satisfies OperationFault;
      },
    });

    const response = await handleRequest(
      new Request('http://localhost/v1/schedules/some-schedule', { method: 'GET' }),
      engine,
      {
        operationRegistry: createOperationRegistry([conflictOperation]),
        restBindings: [getScheduleRestBinding],
        ...apiKeyAuthContext(),
      },
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'schedule conflict', retryable: false });
  });
});
