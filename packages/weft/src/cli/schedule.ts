import type { Engine, WorkflowDefinition } from '../index.ts';
import { cliFault, faultFromLocalError, renderFault } from './cli-fault.ts';
import { parseJsonInput } from './json-input.ts';
import { createStorage } from './storage-factory.ts';
import type {
  CommandOutput,
  ScheduleCommand,
  ScheduleCreateCommand,
  ScheduleListCommand,
  ScheduleMutationCommand,
} from './types.ts';
import { loadRegistrationsFromModule as loadCliRegistrationsFromModule } from './validation.ts';

function formatScheduleCadence(schedule: { cronExpression?: string; intervalMs?: number }): string {
  if (schedule.intervalMs !== undefined) {
    return `every ${schedule.intervalMs}ms`;
  }
  return schedule.cronExpression ?? 'unknown';
}

function formatScheduleLine(schedule: {
  id: string;
  workflowType: string;
  cronExpression?: string;
  intervalMs?: number;
  status: string;
  nextFireAt: number | null;
}): string {
  return [
    schedule.id,
    schedule.workflowType,
    schedule.status,
    formatScheduleCadence(schedule),
    schedule.nextFireAt === null ? 'none' : new Date(schedule.nextFireAt).toISOString(),
  ].join(' | ');
}

function formatScheduleCommandOutput(schedule: unknown, json: boolean, message: string): string {
  return json ? JSON.stringify(schedule, null, 2) : message;
}

function getScheduleStorageValidationError(storage: string): string | null {
  if (storage !== 'memory') {
    return null;
  }

  return '--storage memory is not supported for schedule commands because data does not persist across CLI invocations';
}

/** A usage error of a schedule command: an `InvalidParams` fault, exit code 1. */
function scheduleUsageFailure(message: string, json: boolean): CommandOutput {
  return renderFault(cliFault('InvalidParams', message), { json, exitCode: 1, prefix: 'Error: ' });
}

async function executeScheduleList(
  options: ScheduleListCommand,
  engine: Engine,
): Promise<CommandOutput> {
  const result = await engine.listSchedules();
  const stdout = options.json
    ? JSON.stringify(result, null, 2)
    : result.items.length === 0
      ? 'No schedules found.'
      : [
          'ID | Workflow Type | Status | Cadence | Next Fire',
          ...result.items.map(formatScheduleLine),
        ].join('\n');

  return { stdout, exitCode: 0 };
}

function getScheduleCreateValidationError(options: ScheduleCreateCommand): string | null {
  if (!options.workflows) {
    return '--workflows flag is required for schedule create';
  }

  if (!options.workflowType) {
    return 'missing required argument <workflowType> for schedule create';
  }

  const hasCron = typeof options.cronExpression === 'string' && options.cronExpression.length > 0;
  const hasEvery = options.every !== undefined;
  if (hasCron && hasEvery) {
    return 'provide exactly one of <cronExpression> or --every, not both';
  }
  if (!hasCron && !hasEvery) {
    return 'provide a <cronExpression> argument or an --every <duration> flag for schedule create';
  }

  return null;
}

async function registerScheduleWorkflows(
  engine: Engine,
  workflowsPath: string,
  loadRegistrationsFromModule: (modulePath: string) => Promise<{
    registrations: Record<string, WorkflowDefinition>;
  }>,
): Promise<void> {
  const loaded = await loadRegistrationsFromModule(workflowsPath);
  for (const definition of Object.values(loaded.registrations)) {
    engine.register(definition);
  }
}

async function executeScheduleCreate(
  options: ScheduleCreateCommand,
  engine: Engine,
  loadRegistrationsFromModule: (modulePath: string) => Promise<{
    registrations: Record<string, WorkflowDefinition>;
  }>,
): Promise<CommandOutput> {
  const validationError = getScheduleCreateValidationError(options);
  if (validationError !== null) return scheduleUsageFailure(validationError, options.json);

  await registerScheduleWorkflows(engine, options.workflows, loadRegistrationsFromModule);

  const parsedInput = parseJsonInput(options.input);
  if (!parsedInput.ok) {
    return scheduleUsageFailure(
      `could not parse --input JSON: ${parsedInput.error.detail}`,
      options.json,
    );
  }

  const spec = options.every !== undefined ? { every: options.every } : options.cronExpression;
  let handle: Awaited<ReturnType<Engine['schedule']>>;
  try {
    handle = await engine.schedule(options.workflowType, parsedInput.value, spec, {
      ...(options.id !== undefined ? { id: options.id } : {}),
      ...(options.overlap !== undefined ? { overlap: options.overlap } : {}),
      ...(options.backfill ? { backfill: true } : {}),
      ...(options.jitter !== undefined ? { jitter: options.jitter } : {}),
      ...(options.revisionPolicy !== undefined ? { revisionPolicy: options.revisionPolicy } : {}),
    });
  } catch (error) {
    // Everything the engine refuses here is the caller's spec (a cron expression, an interval, an
    // id, an overlap policy), so what the generic classification cannot name is `InvalidParams`.
    return renderFault(faultFromLocalError(error, 'InvalidParams'), {
      json: options.json,
      exitCode: 1,
      prefix: 'Error: ',
    });
  }

  const schedule = await handle.describe();
  return {
    stdout: formatScheduleCommandOutput(schedule, options.json, `Created schedule ${handle.id}`),
    exitCode: 0,
  };
}

async function executeScheduleMutation(
  options: ScheduleMutationCommand,
  engine: Engine,
): Promise<CommandOutput> {
  if (!options.scheduleId) {
    return scheduleUsageFailure(
      `scheduleId is required for schedule ${options.action}`,
      options.json,
    );
  }

  if (options.action === 'pause') {
    await engine.pauseSchedule(options.scheduleId);
    const schedule = await engine.getSchedule(options.scheduleId);
    return {
      stdout: formatScheduleCommandOutput(
        schedule,
        options.json,
        `Paused schedule ${options.scheduleId}`,
      ),
      exitCode: 0,
    };
  }

  if (options.action === 'resume') {
    await engine.resumeSchedule(options.scheduleId);
    const schedule = await engine.getSchedule(options.scheduleId);
    return {
      stdout: formatScheduleCommandOutput(
        schedule,
        options.json,
        `Resumed schedule ${options.scheduleId}`,
      ),
      exitCode: 0,
    };
  }

  await engine.cancelSchedule(options.scheduleId);
  const schedule = await engine.getSchedule(options.scheduleId);
  return {
    stdout: formatScheduleCommandOutput(
      schedule,
      options.json,
      `Cancelled schedule ${options.scheduleId}`,
    ),
    exitCode: 0,
  };
}

/** Executes schedule listing, creation, pausing, resuming, and cancellation. */
export async function executeSchedule(options: ScheduleCommand): Promise<CommandOutput> {
  const storageValidationError = getScheduleStorageValidationError(options.storage);
  if (storageValidationError !== null) {
    return scheduleUsageFailure(storageValidationError, options.json);
  }

  const { Engine } = await import('../core/engine.ts');
  const storage = await createStorage(options.storage, options.database);
  const engine = new Engine({ storage });

  try {
    if (options.action === 'list') {
      return await executeScheduleList(options, engine);
    }

    if (options.action === 'create') {
      return await executeScheduleCreate(options, engine, loadCliRegistrationsFromModule);
    }

    return await executeScheduleMutation(options, engine);
  } catch (error) {
    return renderFault(faultFromLocalError(error), {
      json: options.json,
      exitCode: 1,
      prefix: 'Error: ',
    });
  } finally {
    await engine[Symbol.asyncDispose]();
    storage[Symbol.dispose]();
  }
}
