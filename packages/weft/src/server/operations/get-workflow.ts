/**
 * `weft.workflows.get` operation + REST binding.
 *
 * Returns a workflow's state by id. REST response shape preserves the
 * historical format: 200 with the serialized `WorkflowState`, or a 4xx/5xx
 * with the string `error` plus audited structured `data`.
 *
 * @module server/operations/get-workflow
 */

import { z } from 'zod';
import { assertOperationEngineMethods } from './operation-helpers.ts';

import { type OperationFault, defineOperation } from '../../embedded/backchannel/src/index.ts';
import type { UnknownRestBinding } from '../../embedded/backchannel/src/internals.ts';
import type { WorkflowState } from '../../core/types.ts';
import { workflowStateSchema } from './workflow-read-schema.ts';

const getWorkflowInput = z.object({
  workflowId: z.string().min(1).describe('Id of the workflow whose state is read.'),
});

const getWorkflowOutput = workflowStateSchema;

export type GetWorkflowInput = z.infer<typeof getWorkflowInput>;
export type GetWorkflowOutput = WorkflowState;

export const getWorkflowOperation = defineOperation({
  name: 'weft.workflows.get',
  mcpExposable: false,
  summary: 'Get workflow state by id',
  description:
    'Read the current state of a single workflow by `id`, including its status, timestamps, ' +
    'tags, and search attributes. Read-only. Faults with NotFound when no workflow with the ' +
    'given id is visible.',
  destructive: false,
  tags: ['Workflows'],
  inputSchema: getWorkflowInput,
  outputSchema: getWorkflowOutput,
  access: { kind: 'scoped', scopes: { kind: 'anyOf', scopes: ['workflows:read'] } },
  discoverable: true,
  producibleFaults: ['NotFound'],
  transports: { http: true, jsonRpcHttp: true, jsonRpcWebSocket: true, jsonRpcStdio: true },
  // GET has no body to reject, so REST silently tolerates extra top-
  // level keys. Top-level strip applies to the path-param + query-string
  // derived input.
  unknownKeyPolicy: { http: 'strip', jsonRpc: 'reject' },
  invoke: async ({ input, host: engine }) => {
    // The catalog stores `engine: unknown` so the pipeline is transport-
    // neutral; per `operation-catalog.ts`'s JSDoc the concrete adapter
    // (here: REST via serve()) is responsible for passing an `Engine`.
    assertOperationEngineMethods(engine, ['get']);
    const e = engine;
    const state = await e.get(input.workflowId);
    if (state === null) {
      // Throw a fully-shaped `OperationFault` — `classifyEngineError`
      // recognizes it via `isOperationFault` and passes it through
      // untouched, preserving the error message verbatim.
      const notFoundFault: OperationFault = {
        code: 'NotFound',
        message: `Workflow "${input.workflowId}" not found`,
        data: { resource: 'workflow', identifier: input.workflowId },
      };
      throw notFoundFault;
    }
    const {
      failedStep,
      forkedFrom,
      restartedFrom,
      workerBinding,
      workerVersioningPolicy,
      ...rest
    } = state;
    return {
      ...rest,
      versionTuple: { ...state.versionTuple },
      ...(failedStep === undefined ? {} : { failedStep: { ...failedStep } }),
      ...(forkedFrom === undefined ? {} : { forkedFrom: { ...forkedFrom } }),
      ...(restartedFrom === undefined ? {} : { restartedFrom: { ...restartedFrom } }),
      ...(workerBinding === undefined
        ? {}
        : {
            workerBinding: {
              ...workerBinding,
              current: { ...workerBinding.current },
              history: workerBinding.history.map((binding) => ({ ...binding })),
            },
          }),
      ...(workerVersioningPolicy === undefined
        ? {}
        : {
            workerVersioningPolicy:
              workerVersioningPolicy.mode === 'auto-upgrade'
                ? {
                    ...workerVersioningPolicy,
                    compatibility: { ...workerVersioningPolicy.compatibility },
                  }
                : { ...workerVersioningPolicy },
          }),
    };
  },
});

/**
 * RestBinding for `GET /v1/workflows/:id`. Pulls the workflow id from
 * the path param, invokes the operation, maps success/fault to the
 * REST response shape.
 *
 * Typed as `UnknownRestBinding` at the module boundary so the router's
 * heterogeneous `ReadonlyArray<UnknownRestBinding>` storage doesn't
 * run into `exactOptionalPropertyTypes` contravariance on
 * the binding shape. The router itself only sees a shape-uniform
 * `RestBinding<any, any>`.
 */
export const getWorkflowRestBinding: UnknownRestBinding = {
  method: 'GET',
  path: '/v1/workflows/:id',
  pathParamNames: ['id'],
  operationName: 'weft.workflows.get',
  inputSources: {
    workflowId: { kind: 'path', pathParam: 'id' },
  },
  extractInput: async (_request, pathParams) => ({ workflowId: pathParams['id'] ?? '' }),
  success: { kind: 'json', status: 200 },
};
