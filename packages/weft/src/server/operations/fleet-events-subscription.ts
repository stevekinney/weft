import { z } from 'zod';

import {
  createReplayAwareClosableIterable,
  decodeCursor,
  defineOperation,
  type Cursor,
} from '../../embedded/backchannel/src/index.ts';
import {
  invalidParamsFault,
  type TransportKind,
} from '../../embedded/backchannel/src/internals.ts';
import type { FleetEventEnvelope, FleetEventFeed } from '../fleet-event-feed.ts';
import { raiseFault } from '../operation-catalog/raise-fault.ts';
import { EVENTS_READ_EVENT_TYPES } from '../runtime/client-visible-events.ts';
import { fleetEventEnvelopeSchema } from './event-stream-contracts.ts';

const INITIAL_SUBSCRIPTION_CURSOR: Cursor = '-1';
const MAX_FLEET_SUBSCRIPTION_REPLAY_EVENTS = 1_000;

const fleetEventKindSchema = z.enum(EVENTS_READ_EVENT_TYPES);
const fleetCursorSchema = z
  .string()
  .regex(/^(?:-1|\d+)$/, 'Invalid cursor')
  .refine((cursor) => decodeCursor(cursor) !== null, {
    message: 'Invalid cursor',
  });

const fleetEventsSubscriptionInput = z.object({
  workflowId: z
    .string()
    .min(1)
    .optional()
    .describe('Return only events of the workflow with this id. Omit it for every workflow.'),
  /*
   * One kind, or several. Omitting it delivers every kind.
   *
   * A client wanting three of the readable kinds previously had to open three
   * subscriptions and reconcile three cursors for what is logically one
   * stream, or take the whole fleet feed and discard most of it across a
   * socket. The union keeps a bare string valid, so narrowing to one kind is
   * unchanged for existing callers.
   */
  kind: z
    .union([fleetEventKindSchema, z.array(fleetEventKindSchema).min(1)])
    .optional()
    .describe(
      'Return only events of this kind, or of any of these kinds. Omit it for every readable kind.',
    ),
  fromCursor: fleetCursorSchema
    .optional()
    .describe(
      'Resume after this cursor, as returned with an earlier event. Omit it to start from the beginning.',
    ),
});

const fleetEventsSubscriptionEnvelope = z.object({
  subscriptionId: z.string(),
  cursor: z.string(),
});

export type FleetEventsSubscriptionInput = z.infer<typeof fleetEventsSubscriptionInput>;
export type FleetEventsSubscriptionEnvelope = z.infer<typeof fleetEventsSubscriptionEnvelope>;

export const fleetEventsSubscriptionOperation = defineOperation({
  name: 'weft.events.subscribe',
  mcpExposable: false,
  kind: 'subscription',
  summary: 'Subscribe to fleet-wide events with replay-from-cursor',
  description:
    'Subscribes to the server-level event feed across workflows. Optional filters narrow delivery by workflow id or event kind after the single fleet cursor has been applied. Historical replay is capped at 1,000 matching retained events per subscription; use a recent fromCursor for older feeds.',
  destructive: false,
  tags: ['Events'],
  inputSchema: fleetEventsSubscriptionInput,
  outputSchema: fleetEventsSubscriptionEnvelope,
  producibleFaults: ['UnsupportedTransport', 'InvalidParams'],
  eventSchema: fleetEventEnvelopeSchema,
  access: {
    kind: 'scoped',
    scopes: { kind: 'anyOf', scopes: ['events:read'] },
  },
  discoverable: true,
  transports: { http: false, jsonRpcHttp: false, jsonRpcWebSocket: true, jsonRpcStdio: false },
  unknownKeyPolicy: { http: 'strip', jsonRpc: 'reject' },
  invoke: async ({ input, host: engine, transport }) => {
    const startingCursor = input.fromCursor ?? INITIAL_SUBSCRIPTION_CURSOR;
    if (decodeCursor(startingCursor) === null) {
      raiseFault(fleetEventsSubscriptionOperation, invalidParamsFault('Invalid cursor'));
    }
    const fleetFeed = getFleetEventFeed(engine, transport);
    const controller = new AbortController();
    const iterable = createReplayAwareClosableIterable(
      (onReplayComplete) =>
        fleetFeed.subscribe({
          ...(input.fromCursor === undefined ? {} : { fromCursor: input.fromCursor }),
          signal: controller.signal,
          replayLimit: MAX_FLEET_SUBSCRIPTION_REPLAY_EVENTS,
          filterEnvelope: (envelope) => matchesFleetEventFilter(envelope, input),
          countReplayEnvelope: (envelope) => envelope.kind !== 'fleet:gap',
          onReplayComplete,
          createReplayLimitError: (count, limit) => fleetReplayLimitFault(count, limit),
        }),
      { close: () => controller.abort() },
    );

    const subscriptionId = `sub_${crypto.randomUUID()}`;
    return {
      subscriptionId,
      envelope: { subscriptionId, cursor: startingCursor },
      iterable,
      close: () => iterable.close(),
    };
  },
});

function fleetReplayLimitFault(
  count: number,
  limit: number,
): ReturnType<typeof invalidParamsFault> {
  return invalidParamsFault(
    `Fleet event replay window is ${count} matching events; maximum is ${limit}. Supply a more recent fromCursor.`,
  );
}

function matchesFleetEventFilter(
  envelope: FleetEventEnvelope,
  input: FleetEventsSubscriptionInput,
): boolean {
  if (envelope.kind === 'fleet:gap') return true;
  if (!matchesWorkflowIdFilter(envelope, input.workflowId)) return false;
  if (!matchesKindFilter(envelope, input.kind)) return false;
  return true;
}

function matchesWorkflowIdFilter(
  envelope: FleetEventEnvelope,
  workflowId: string | undefined,
): boolean {
  if (workflowId === undefined) return true;
  return envelope.workflowId === workflowId;
}

function matchesKindFilter(
  envelope: FleetEventEnvelope,
  kind: FleetEventsSubscriptionInput['kind'],
): boolean {
  if (kind === undefined) return true;
  if (Array.isArray(kind)) return kind.includes(envelope.kind as (typeof kind)[number]);
  return envelope.kind === kind;
}

function getFleetEventFeed(
  engine: unknown,
  transport: TransportKind,
): Pick<FleetEventFeed, 'subscribe'> {
  if (typeof engine === 'object' && engine !== null && 'fleetFeed' in engine) {
    const fleetFeed = engine.fleetFeed;
    if (isFleetEventSubscriber(fleetFeed)) return fleetFeed;
  }

  return raiseFault(fleetEventsSubscriptionOperation, {
    code: 'UnsupportedTransport',
    message: 'Fleet event subscription requires a WebSocket fleet event feed',
    data: { transport, supported: ['jsonRpcWebSocket'] },
  });
}

function isFleetEventSubscriber(value: unknown): value is Pick<FleetEventFeed, 'subscribe'> {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record['subscribe'] === 'function';
}
