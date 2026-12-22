/**
 * `weft.schedules.get` operation + REST binding.
 *
 * Returns a single recurring schedule by id.
 *
 * @module server/operations/get-schedule
 */

import { z } from 'zod';
import { assertOperationEngineMethods } from './operation-helpers.ts';

import { type OperationFault, defineOperation } from '../../embedded/backchannel/src/index.ts';
import type { UnknownRestBinding } from '../../embedded/backchannel/src/internals.ts';
import { scheduleSummarySchema } from './schedule-read-schema.ts';

const getScheduleInput = z.object({
  scheduleId: z.string().min(1).describe('Id of the schedule to read.'),
});

const getScheduleOutput = scheduleSummarySchema;

export type GetScheduleInput = z.infer<typeof getScheduleInput>;

export const getScheduleOperation = defineOperation({
  name: 'weft.schedules.get',
  mcpExposable: false,
  summary: 'Get a recurring schedule by id',
  description:
    'Read a single recurring schedule by `id`, including its recurrence specification, target ' +
    'workflow type, paused state, and next-run information. Read-only. Faults with NotFound ' +
    'when no schedule with the given id exists.',
  destructive: false,
  tags: ['Schedules'],
  inputSchema: getScheduleInput,
  outputSchema: getScheduleOutput,
  access: { kind: 'scoped', scopes: { kind: 'anyOf', scopes: ['schedules:read'] } },
  producibleFaults: ['NotFound', 'Conflict'],
  discoverable: true,
  transports: { http: true, jsonRpcHttp: true, jsonRpcWebSocket: true, jsonRpcStdio: true },
  unknownKeyPolicy: { http: 'strip', jsonRpc: 'reject' },
  invoke: async ({ input, host: engine }) => {
    assertOperationEngineMethods(engine, ['getSchedule']);
    const e = engine;
    const schedule = await e.getSchedule(input.scheduleId);
    if (schedule === null) {
      const notFoundFault: OperationFault = {
        code: 'NotFound',
        message: `Schedule "${input.scheduleId}" not found`,
        data: { resource: 'schedule', identifier: input.scheduleId },
      };
      throw notFoundFault;
    }
    return { ...schedule, queuedRuns: schedule.queuedRuns.map((run) => ({ ...run })) };
  },
});

export const getScheduleRestBinding: UnknownRestBinding = {
  method: 'GET',
  path: '/v1/schedules/:id',
  pathParamNames: ['id'],
  operationName: 'weft.schedules.get',
  inputSources: {
    scheduleId: { kind: 'path', pathParam: 'id' },
  },
  extractInput: async (_request, pathParams) => ({
    scheduleId: pathParams['id'] ?? '',
  }),
  success: { kind: 'json', status: 200 },
};
