import { z } from 'zod';

import { defineOperation } from '../../embedded/backchannel/src/index.ts';
import type { UnknownRestBinding } from '../../embedded/backchannel/src/internals.ts';
import { requireOperationStorage } from './operation-helpers.ts';

const storageCapabilitiesInput = z.object({});
const storageCapabilitiesOutput = z
  .object({
    persistence: z.enum(['ephemeral', 'local', 'remote']),
    readAfterWrite: z.enum(['linearizable', 'session', 'eventual']),
    scanConsistency: z.enum(['snapshot', 'best-effort']),
    atomicBatch: z.boolean(),
    conditionalBatch: z.boolean(),
    conditionalBatchDeadline: z.boolean().optional(),
    boundedRangeDelete: z.boolean(),
  })
  .strict();

export type StorageCapabilitiesInput = z.infer<typeof storageCapabilitiesInput>;
export type StorageCapabilitiesOutput = z.infer<typeof storageCapabilitiesOutput>;

export const storageCapabilitiesOperation = defineOperation({
  name: 'weft.storage.capabilities',
  mcpExposable: false,
  summary: "Report the connected storage backend's capability profile",
  description:
    'Report what the connected storage backend guarantees: persistence level, read- ' +
    'after-write and scan consistency, and whether it supports atomic batches, ' +
    'conditional batches and their deadline support, and bounded range deletes. Read-only; available to callers ' +
    'holding storage:read or storage:admin.',
  destructive: false,
  tags: ['Storage'],
  inputSchema: storageCapabilitiesInput,
  outputSchema: storageCapabilitiesOutput,
  access: {
    kind: 'scoped',
    scopes: { kind: 'anyOf', scopes: ['storage:read', 'storage:admin'] },
  },
  discoverable: true,
  transports: { http: true, jsonRpcHttp: true, jsonRpcWebSocket: true, jsonRpcStdio: true },
  unknownKeyPolicy: { http: 'strip', jsonRpc: 'reject' },
  invoke: async ({ host: engine }) =>
    requireOperationStorage(engine, ['capabilities']).capabilities(),
});

export const storageCapabilitiesRestBinding: UnknownRestBinding = {
  method: 'GET',
  path: '/v1/storage/-/capabilities',
  pathParamNames: [],
  operationName: 'weft.storage.capabilities',
  inputSources: {},
  extractInput: async () => ({}),
  success: { kind: 'json', status: 200 },
  shapeSuccess: (output: StorageCapabilitiesOutput) => Response.json(output),
};
