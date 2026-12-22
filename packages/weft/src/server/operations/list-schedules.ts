/**
 * `weft.schedules.list` operation + REST binding.
 *
 * Lists recurring schedules with optional filtering. REST response matches
 * the `handleListSchedules` shape: 200 with the paginated result,
 * 400 for bad query params, or a JSON `{ error: <message> }` for other failures.
 *
 * @module server/operations/list-schedules
 */

import { z } from 'zod';

import { defineOperation } from '../../embedded/backchannel/src/index.ts';
import {
  type UnknownRestBinding,
  invalidParamsFault,
} from '../../embedded/backchannel/src/internals.ts';
import type { ScheduleFilter, ScheduleStatus } from '../../core/types.ts';
import { assertOperationEngineMethods } from './operation-helpers.ts';
import { scheduleSummarySchema } from './schedule-read-schema.ts';

const VALID_SCHEDULE_STATUSES = new Set<string>(['active', 'paused', 'cancelled']);

// The operation owns validation and fault ordering below. Metadata describes the JSON values
// which can pass that validation without rejecting invalid values before they reach it.
const paginationInput = () =>
  z.unknown().meta({
    anyOf: [
      { type: 'number' },
      { type: 'string' },
      { type: 'boolean' },
      { type: 'null' },
      { type: 'array', items: {} },
    ],
  });

function isValidScheduleStatus(value: string): value is ScheduleStatus {
  return VALID_SCHEDULE_STATUSES.has(value);
}

const listSchedulesInput = z.object({
  status: z
    .unknown()
    .meta({ anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] })
    .optional()
    .describe('Return only schedules in this state: "active", "paused", or "cancelled".'),
  workflowType: z
    .unknown()
    .meta({ type: 'string' })
    .optional()
    .describe('Return only schedules that start this workflow type.'),
  limit: paginationInput().optional().describe('Maximum number of schedules to return.'),
  offset: paginationInput()
    .optional()
    .describe('Number of schedules to skip before the first returned, for paging.'),
});

const listSchedulesShape = z
  .object({
    items: z.array(scheduleSummarySchema),
    total: z.number(),
    offset: z.number(),
    limit: z.number(),
  })
  .passthrough();
const listSchedulesOutput = listSchedulesShape;

export type ListSchedulesInput = z.infer<typeof listSchedulesInput>;

/** Apply the status filter dimension, normalizing scalar to single-element form. */
function applyStatusFilter(filter: ScheduleFilter, input: ListSchedulesInput): void {
  if (input.status === undefined) return;

  const statuses = Array.isArray(input.status) ? input.status : [input.status];
  const normalized: ScheduleStatus[] = [];
  for (const s of statuses) {
    if (typeof s !== 'string' || !isValidScheduleStatus(s)) {
      throw invalidParamsFault('Query parameter "status" must be one of active, paused, cancelled');
    }
    normalized.push(s);
  }

  if (normalized.length === 1 && normalized[0] !== undefined) {
    filter.status = normalized[0];
  } else if (normalized.length > 1) {
    filter.status = normalized;
  }
}

/** Apply the workflowType filter dimension. */
function applyScheduleTypeFilter(filter: ScheduleFilter, input: ListSchedulesInput): void {
  if (input.workflowType !== undefined) {
    if (typeof input.workflowType !== 'string') {
      throw invalidParamsFault('Query parameter "workflowType" must be a string');
    }
    filter.workflowType = input.workflowType;
  }
}

/** Apply pagination filter dimensions (limit and offset). */
function applyPaginationFilter(filter: ScheduleFilter, input: ListSchedulesInput): void {
  if (input.limit !== undefined) {
    const parsed = Number(input.limit);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw invalidParamsFault('Query parameter "limit" must be a positive integer');
    }
    filter.limit = Math.min(parsed, 1000);
  }

  if (input.offset !== undefined) {
    const parsed = Number(input.offset);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw invalidParamsFault('Query parameter "offset" must be a non-negative integer');
    }
    filter.offset = parsed;
  }
}

/**
 * Validate query parameters and build a `ScheduleFilter` from the operation
 * input. Field-validation order: status → workflowType → limit → offset.
 */
function validateListSchedulesQuery(input: ListSchedulesInput): ScheduleFilter {
  const filter: ScheduleFilter = {};
  applyStatusFilter(filter, input);
  applyScheduleTypeFilter(filter, input);
  applyPaginationFilter(filter, input);
  return filter;
}

export const listSchedulesOperation = defineOperation({
  name: 'weft.schedules.list',
  mcpExposable: false,
  summary: 'List recurring schedules',
  description:
    'List recurring schedules with pagination. Read-only. Returns each schedule with its ' +
    'recurrence specification, target workflow type, and paused state.',
  destructive: false,
  tags: ['Schedules'],
  inputSchema: listSchedulesInput,
  outputSchema: listSchedulesOutput,
  access: { kind: 'scoped', scopes: { kind: 'anyOf', scopes: ['schedules:read'] } },
  producibleFaults: ['Conflict'],
  discoverable: true,
  transports: { http: true, jsonRpcHttp: true, jsonRpcWebSocket: true, jsonRpcStdio: true },
  unknownKeyPolicy: { http: 'strip', jsonRpc: 'reject' },
  invoke: async ({ input, host: engine }) => {
    assertOperationEngineMethods(engine, ['listSchedules']);
    const e = engine;

    // Build the ScheduleFilter from the validated input. Field-level
    // validation order is pinned by the tests below.
    const filter = validateListSchedulesQuery(input);

    const page = await e.listSchedules(filter);
    return {
      ...page,
      items: page.items.map((schedule) => ({
        ...schedule,
        queuedRuns: schedule.queuedRuns.map((run) => ({ ...run })),
      })),
    };
  },
});

export const listSchedulesRestBinding: UnknownRestBinding = {
  method: 'GET',
  path: '/v1/schedules',
  pathParamNames: [],
  operationName: 'weft.schedules.list',
  inputSources: {
    status: { kind: 'query', queryParam: 'status' },
    workflowType: { kind: 'query', queryParam: 'workflowType' },
    limit: { kind: 'query', queryParam: 'limit' },
    offset: { kind: 'query', queryParam: 'offset' },
  },
  extractInput: async (request) => {
    const url = new URL(request.url);
    const statusValues = url.searchParams.getAll('status');
    const result: ListSchedulesInput = {};

    if (statusValues.length === 1) {
      result.status = statusValues[0];
    } else if (statusValues.length > 1) {
      result.status = statusValues;
    }

    const workflowType = url.searchParams.get('workflowType');
    if (workflowType !== null) result.workflowType = workflowType;

    const limit = url.searchParams.get('limit');
    if (limit !== null) result.limit = limit;

    const offset = url.searchParams.get('offset');
    if (offset !== null) result.offset = offset;

    return result;
  },
  success: { kind: 'json', status: 200 },
};
