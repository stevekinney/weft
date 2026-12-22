import { z } from 'zod';

const opaqueIdSchema = z.string().min(1).max(2048);
const labelSchema = z.string().min(1).max(128);
const countSchema = z.int().nonnegative();

const sessionSchema = z.strictObject({
  kind: z.literal('session'),
  scope: opaqueIdSchema,
  id: opaqueIdSchema,
});

const agentRunSchema = z.strictObject({
  kind: z.literal('agent-run'),
  scope: opaqueIdSchema,
  id: opaqueIdSchema,
});

const temporalExecutionSchema = z.strictObject({
  kind: z.literal('execution'),
  engine: z.literal('temporal'),
  reference: z.strictObject({
    kind: z.literal('workflow-execution'),
    connectionId: opaqueIdSchema,
    namespace: z.string().min(1).max(255),
    workflowId: opaqueIdSchema,
    runId: z.uuid(),
  }),
});

const targetSchema = z.discriminatedUnion('kind', [agentRunSchema, temporalExecutionSchema]);
const operationSchema = z.strictObject({
  kind: z.literal('operation'),
  scope: opaqueIdSchema,
  id: opaqueIdSchema,
  name: labelSchema,
  target: targetSchema,
});

const attemptSchema = z.strictObject({
  kind: z.literal('attempt'),
  scope: opaqueIdSchema,
  id: opaqueIdSchema,
  execution: temporalExecutionSchema,
});

const parentSchema = z.discriminatedUnion('relation', [
  z.strictObject({ relation: z.literal('agent-child'), reference: agentRunSchema }),
  z.strictObject({ relation: z.literal('workflow-child'), reference: temporalExecutionSchema }),
]);

/**
 * Application context is optional. Native producers can attach an exact execution from the SDK.
 * A product Run alone also identifies a valid observation while its engine mapping is unavailable.
 */
export const SemanticEventIdentitySchema = z
  .strictObject({
    session: sessionSchema.optional(),
    run: agentRunSchema.optional(),
    execution: temporalExecutionSchema.optional(),
    operation: operationSchema.optional(),
    attempt: attemptSchema.optional(),
    parent: parentSchema.optional(),
  })
  .superRefine(({ run, execution, attempt }, context) => {
    if (!run && !execution) {
      context.addIssue({ code: 'custom', message: 'Provide an agent Run or exact execution.' });
    }
    if (!attempt) return;
    const target = attempt.execution.reference;
    const actual = execution?.reference;
    if (
      !actual ||
      actual.connectionId !== target.connectionId ||
      actual.namespace !== target.namespace ||
      actual.workflowId !== target.workflowId ||
      actual.runId !== target.runId
    ) {
      context.addIssue({
        code: 'custom',
        path: ['attempt', 'execution'],
        message: 'An attempt must refer to the same exact execution as the observation.',
      });
    }
  });

const standardOutcomes = ['started', 'succeeded', 'failed'] as const;
const modelOutcomeSchema = z.enum(standardOutcomes);
const toolOutcomeSchema = z.enum([...standardOutcomes, 'denied', 'canceled', 'paused']);
const eventFields = {
  version: z.literal(1),
  eventId: opaqueIdSchema,
  streamId: opaqueIdSchema,
  observationId: opaqueIdSchema,
  sequence: z.int().positive(),
  observedAt: z.iso.datetime(),
  phase: z.enum(['provisional', 'committed']),
  identity: SemanticEventIdentitySchema,
};

/** A versioned, metadata-only event contract. Unknown fields are rejected at every level. */
export const SemanticEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...eventFields,
    kind: z.literal('model'),
    observation: z.strictObject({
      provider: labelSchema,
      model: labelSchema,
      outcome: modelOutcomeSchema,
      inputTokens: countSchema.optional(),
      outputTokens: countSchema.optional(),
    }),
  }),
  z.strictObject({
    ...eventFields,
    kind: z.literal('tool'),
    observation: z.strictObject({
      name: labelSchema,
      outcome: toolOutcomeSchema,
    }),
  }),
  z.strictObject({
    ...eventFields,
    kind: z.literal('approval'),
    observation: z.strictObject({
      approvalId: opaqueIdSchema,
      decision: z.enum([
        'requested',
        'approved',
        'denied',
        'rejected',
        'expired',
        'canceled',
        'revoked',
        'superseded',
      ]),
    }),
  }),
  z.strictObject({
    ...eventFields,
    kind: z.literal('artifact'),
    observation: z.strictObject({
      artifactId: opaqueIdSchema,
      mediaType: labelSchema.optional(),
      byteLength: countSchema.optional(),
    }),
  }),
]);

/** A validated version 1 semantic observation, including its exact execution or agent Run. */
export type SemanticEvent = z.infer<typeof SemanticEventSchema>;

/** Deduplicate retransmissions in the producer scope resolved by the ingest service. */
export function semanticEventKey(
  producerScope: string,
  event: Pick<SemanticEvent, 'eventId'>,
): string {
  return JSON.stringify([producerScope, event.eventId]);
}

/** Group provisional and committed observations without conflating them for deduplication. */
export function semanticObservationKey(
  producerScope: string,
  event: Pick<SemanticEvent, 'streamId' | 'kind' | 'observationId'>,
): string {
  return JSON.stringify([producerScope, event.streamId, event.kind, event.observationId]);
}

/**
 * Identify one provider dispatch of a model call by composing `semanticObservationKey` with kind
 * `model`. It adds no serialized key form: the result is byte-identical to that key.
 *
 * Identity table. Every identifier is opaque and host-issued. The receiver derives the producer
 * scope from the authenticated environment and never reads it from the payload.
 *
 * - Logical operation: `identity.operation.id`. It may span several dispatches and is not a call key.
 * - Individual provider dispatch (the billable unit): `observationId` of a `model` event. A host
 *   derives it from something that survives restart, such as a native Activity's scheduled
 *   identifier or an Operative generation identifier, and reuses it on every replay of that dispatch.
 *   A second, intentional dispatch under the same operation gets a new `observationId`.
 * - Execution attempt: `identity.attempt.id`. A Worker retry changes it and never the dispatch, so
 *   it is excluded from the call key and a replay across attempts resolves the same call.
 * - Stream: `streamId`, the ordering domain for `sequence`. It is part of the call key, so it must
 *   survive a restart exactly as `observationId` does. A host that rotates `streamId` on restart
 *   creates a new call; keeping both stable is the host's obligation.
 * - Observation: `semanticObservationKey`. Provisional and committed events share it.
 * - Event: `eventId`, deduplicated by `semanticEventKey`. A retransmission keeps it; the provisional
 *   and committed events of one call differ.
 * - Scoped authority: the producer scope. Identical client identifiers in two authenticated
 *   environments stay distinct because each key begins with its own scope.
 *
 * A new attempt, a resumed Run or a matching call key is never permission to bill again. A host
 * dispatches only when it has no record of the call; see `semanticModelCallResolution`.
 */
export function semanticModelCallKey(
  producerScope: string,
  event: Pick<SemanticEvent, 'streamId' | 'observationId'> & { readonly kind?: 'model' },
): string {
  return semanticObservationKey(producerScope, {
    streamId: event.streamId,
    observationId: event.observationId,
    kind: 'model',
  });
}

/**
 * The outcome of resolving a dispatch identity. A missing identity is `ambiguous`: the caller can
 * neither match the call to a prior dispatch nor treat the gap as permission to dispatch again.
 */
export type SemanticModelCallResolution =
  | {
      readonly status: 'identified';
      readonly callKey: string;
      readonly dispatchAuthorized: false;
    }
  | {
      readonly status: 'ambiguous';
      readonly reason: 'missing-dispatch-identity' | 'missing-stream-identity' | 'not-a-model-call';
      readonly dispatchAuthorized: false;
    };

function ambiguous(
  reason: 'missing-dispatch-identity' | 'missing-stream-identity' | 'not-a-model-call',
): SemanticModelCallResolution {
  return { status: 'ambiguous', reason, dispatchAuthorized: false };
}

/**
 * Resolve a call key, or report an ambiguous call. The resolver never authorizes a dispatch: a new
 * attempt, a missing identifier or a non-model event all yield `dispatchAuthorized: false`.
 */
export function semanticModelCallResolution(
  producerScope: string,
  event: {
    readonly kind?: string | undefined;
    readonly streamId?: string | undefined;
    readonly observationId?: string | undefined;
  },
): SemanticModelCallResolution {
  if (event.kind !== undefined && event.kind !== 'model') return ambiguous('not-a-model-call');
  if (!event.streamId) return ambiguous('missing-stream-identity');
  if (!event.observationId) return ambiguous('missing-dispatch-identity');
  return {
    status: 'identified',
    callKey: semanticModelCallKey(producerScope, {
      streamId: event.streamId,
      observationId: event.observationId,
    }),
    dispatchAuthorized: false,
  };
}

/** Compare validated events in one producer scope and stream. Gaps are valid. */
export function compareSemanticEventOrder(
  left: Pick<SemanticEvent, 'streamId' | 'eventId' | 'sequence'>,
  right: Pick<SemanticEvent, 'streamId' | 'eventId' | 'sequence'>,
): number {
  if (left.streamId !== right.streamId) {
    throw new Error('Events from different streams have no shared order.');
  }
  if (left.sequence === right.sequence && left.eventId !== right.eventId) {
    throw new Error('Distinct events in the same stream cannot share a sequence.');
  }
  return left.sequence - right.sequence;
}
