import { z } from 'zod';
import { assertOperationEngineMethods } from './operation-helpers.ts';

import { type OperationFault, defineOperation } from '../../embedded/backchannel/src/index.ts';
import type { UnknownRestBinding } from '../../embedded/backchannel/src/internals.ts';

const getWorkflowEventsInput = z.object({
  workflowId: z.string().min(1).describe('Id of the workflow whose recorded events are listed.'),
});
const getWorkflowEventsShape = z
  .object({
    events: z.array(
      z
        .object({
          type: z.string(),
          timestamp: z.number(),
          data: z.record(z.string(), z.unknown()),
        })
        .passthrough(),
    ),
  })
  .passthrough();
const getWorkflowEventsOutput = getWorkflowEventsShape;

export type GetWorkflowEventsInput = z.infer<typeof getWorkflowEventsInput>;

export const getWorkflowEventsOperation = defineOperation({
  name: 'weft.workflows.events.list',
  mcpExposable: false,
  summary: 'Get workflow events by id',
  description:
    'Read the events recorded for a workflow, as one list. Read-only. Faults with ' +
    'NotFound when the workflow is not visible. Use `weft.workflows.events.sse` or ' +
    'the subscription to follow events live.',
  destructive: false,
  tags: ['Events'],
  inputSchema: getWorkflowEventsInput,
  outputSchema: getWorkflowEventsOutput,
  access: { kind: 'scoped', scopes: { kind: 'anyOf', scopes: ['events:read'] } },
  discoverable: true,
  producibleFaults: ['NotFound'],
  transports: { http: true, jsonRpcHttp: true, jsonRpcWebSocket: true, jsonRpcStdio: true },
  unknownKeyPolicy: { http: 'strip', jsonRpc: 'reject' },
  invoke: async ({ input, host: engine }) => {
    assertOperationEngineMethods(engine, ['get', 'getEvents']);
    const e = engine;
    const state = await e.get(input.workflowId);
    if (state === null) {
      const fault: OperationFault = {
        code: 'NotFound',
        message: `Workflow "${input.workflowId}" not found`,
        data: { resource: 'workflow', identifier: input.workflowId },
      };
      throw fault;
    }

    const events = await e.getEvents(input.workflowId);
    return { events: events.map((event) => ({ ...event })) };
  },
});

export const getWorkflowEventsRestBinding: UnknownRestBinding = {
  method: 'GET',
  path: '/v1/workflows/:id/events',
  pathParamNames: ['id'],
  operationName: 'weft.workflows.events.list',
  inputSources: {
    workflowId: { kind: 'path', pathParam: 'id' },
  },
  extractInput: async (_request, pathParams) => ({ workflowId: pathParams['id'] ?? '' }),
  success: { kind: 'json', status: 200 },
};
