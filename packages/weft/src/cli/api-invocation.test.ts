import { bunServerHost } from '@lostgradient/weft/bun';
import { describe, expect, it } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { waitForCondition } from '../../test-support/embedded/testing/src/fake-timers.ts';
import type { WorkflowContext } from '../index.ts';
import { createWeftClient, Engine, serve, workflow } from '../index.ts';
import { isParkedOn, statusOf } from '../testing/run-observation.test-support.ts';
import { executeApi, normalizeValidatedInput } from './api.ts';

describe('api command', () => {
  it('rejects unary operations that are unavailable over JSON-RPC HTTP', async () => {
    const result = await executeApi({
      command: 'api',
      operationName: 'weft.storage.get',
      input: '{"key":"item"}',
      list: false,
      yes: false,
      help: false,
      json: false,
    });

    expect(result.exitCode).toBe(3);
    expect(result.stderr).toContain('not available over JSON-RPC HTTP');
  });

  it('invokes a unary catalog operation against a live server', async () => {
    const engine = new Engine();
    const server = serve({ host: bunServerHost, engine, port: 0 });
    try {
      const result = await executeApi({
        command: 'api',
        operationName: 'weft.workflows.list',
        server: server.url,
        input: '{}',
        list: false,
        yes: false,
        help: false,
        json: true,
      });

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ items: [] });
    } finally {
      await server.stop();
      engine[Symbol.dispose]();
    }
  });

  it('--dry-run sets dryRun on an operation whose input has it, without --yes for a destructive one', async () => {
    const engine = new Engine();
    const server = serve({ host: bunServerHost, engine, port: 0 });
    try {
      const result = await executeApi({
        command: 'api',
        operationName: 'weft.workflows.purge',
        server: server.url,
        input: '{}',
        list: false,
        yes: false,
        dryRun: true,
        help: false,
        json: true,
      });

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        dryRun: true,
        action: 'purge',
        matched: 0,
      });
    } finally {
      await server.stop();
      engine[Symbol.dispose]();
    }
  });

  it('--dry-run wins over a dryRun the input carries', async () => {
    const engine = new Engine();
    engine.register(
      workflow({ name: 'parked' }).execute(async function* (ctx: WorkflowContext) {
        return yield* ctx.waitForSignal('go');
      }),
    );
    const server = serve({ host: bunServerHost, engine, port: 0 });
    try {
      await engine.start('parked', null, { id: 'wf-parked' });
      await waitForCondition(() => isParkedOn(engine, 'wf-parked', 'go'), {
        label: 'the workflow to park on the go signal',
      });
      const result = await executeApi({
        command: 'api',
        operationName: 'weft.workflows.cancel',
        server: server.url,
        input: '{"workflowId":"wf-parked","dryRun":false}',
        list: false,
        yes: false,
        dryRun: true,
        help: false,
        json: true,
      });

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        dryRun: true,
        workflowId: 'wf-parked',
        status: 'running',
        cancellable: true,
      });
      expect(await statusOf(engine, 'wf-parked')).toBe('running');
    } finally {
      await server.stop();
      engine[Symbol.dispose]();
    }
  });

  it('--dry-run is a usage error naming an operation whose input has no dryRun field', async () => {
    const result = await executeApi({
      command: 'api',
      operationName: 'weft.workflows.list',
      input: '{}',
      list: false,
      yes: false,
      dryRun: true,
      help: false,
      json: false,
    });

    expect(result.exitCode).toBe(3);
    expect(result.stderr).toContain('weft.workflows.list');
    expect(result.stderr).toContain('--dry-run');
  });

  it('still requires --yes for a destructive operation that is not a dry run', async () => {
    const result = await executeApi({
      command: 'api',
      operationName: 'weft.workflows.purge',
      input: '{}',
      list: false,
      yes: false,
      dryRun: false,
      help: false,
      json: false,
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('pass --yes');
  });

  it('invokes a unary catalog operation through the generated typed client', async () => {
    const engine = new Engine();
    const server = serve({ host: bunServerHost, engine, port: 0 });
    try {
      const client = createWeftClient({ server: server.url });
      const result = await client['weft.workflows.list']({});

      expect(result).toMatchObject({ items: [] });
    } finally {
      await server.stop();
      engine[Symbol.dispose]();
    }
  });

  it('reads input from files, rejects missing files, and surfaces operation failures', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'weft-api-input-'));
    const inputPath = join(directory, 'input.json');
    await Bun.write(inputPath, JSON.stringify({ workflowId: 'missing-workflow' }));

    const engine = new Engine();
    const server = serve({ host: bunServerHost, engine, port: 0 });
    try {
      const failedOperation = await executeApi({
        command: 'api',
        operationName: 'weft.workflows.get',
        server: server.url,
        inputFile: inputPath,
        list: false,
        yes: false,
        help: false,
        json: true,
      });

      expect(failedOperation.exitCode).toBe(1);
      expect(JSON.parse(failedOperation.stdout)).toMatchObject({ ok: false });

      const missingFile = await executeApi({
        command: 'api',
        operationName: 'weft.workflows.get',
        inputFile: join(directory, 'missing.json'),
        list: false,
        yes: false,
        help: false,
        json: false,
      });
      expect(missingFile.exitCode).toBe(3);
      expect(missingFile.stderr).toContain('input file not found');
    } finally {
      await server.stop();
      engine[Symbol.dispose]();
    }
  });

  it('rejects non-object JSON input and connection failures', async () => {
    const arrayInput = await executeApi({
      command: 'api',
      operationName: 'weft.workflows.get',
      input: '[]',
      list: false,
      yes: false,
      help: false,
      json: false,
    });
    expect(arrayInput.exitCode).toBe(3);
    expect(arrayInput.stderr).toContain('expected object, received array');

    const connectionFailure = await executeApi({
      command: 'api',
      operationName: 'weft.workflows.list',
      server: 'http://127.0.0.1:1/',
      input: '{}',
      list: false,
      yes: false,
      help: false,
      json: false,
    });
    expect(connectionFailure.exitCode).toBe(2);
    expect(connectionFailure.stderr).toContain('connection failed');
  });

  it('defaults omitted input to an empty object, rejects malformed JSON, and renders human operation faults', async () => {
    const engine = new Engine();
    const server = serve({ host: bunServerHost, engine, port: 0 });
    try {
      const omittedInput = await executeApi({
        command: 'api',
        operationName: 'weft.workflows.list',
        server: server.url,
        list: false,
        yes: false,
        help: false,
        json: true,
      });
      expect(omittedInput.exitCode).toBe(0);
      expect(JSON.parse(omittedInput.stdout)).toMatchObject({ items: [] });

      const malformedInput = await executeApi({
        command: 'api',
        operationName: 'weft.workflows.list',
        input: '{"limit":',
        list: false,
        yes: false,
        help: false,
        json: false,
      });
      expect(malformedInput.exitCode).toBe(3);
      expect(malformedInput.stderr).toContain('invalid JSON input');

      const humanReadableFailure = await executeApi({
        command: 'api',
        operationName: 'weft.workflows.get',
        server: server.url,
        input: '{"workflowId":"missing-workflow"}',
        list: false,
        yes: false,
        help: false,
        json: false,
      });
      expect(humanReadableFailure.exitCode).toBe(1);
      expect(humanReadableFailure.stdout).toBe('');
      expect(humanReadableFailure.stderr).toContain('api:');
    } finally {
      await server.stop();
      engine[Symbol.dispose]();
    }
  });

  it('rejects validated inputs that are not JSON objects', () => {
    expect(normalizeValidatedInput('weft.workflows.list', null)).toMatchObject({
      ok: false,
      output: { exitCode: 3 },
    });
    expect(normalizeValidatedInput('weft.workflows.list', ['item'])).toMatchObject({
      ok: false,
      output: { exitCode: 3 },
    });
  });
});
