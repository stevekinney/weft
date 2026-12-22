import type { SemanticEventV2, SemanticUsage } from './semantic-events-v2.ts';

/**
 * The revision 2 golden events, typed by the exported contract so that they cannot drift from it.
 * `__fixtures__/semantic-events-v2.json` is their released form.
 */

type ModelEvent = Extract<SemanticEventV2, { kind: 'model' }>;
type Observation = ModelEvent['observation'];

const identity = { run: { kind: 'agent-run', scope: 'fixture-app', id: 'agent-run-1' } } as const;

const envelope = {
  version: 2,
  streamId: 'model-observations',
  observedAt: '2026-01-01T00:00:00.000Z',
  identity,
} as const;

const unknownCount = { source: 'unknown' } as const;
const unknownUsage = {
  inputTokens: unknownCount,
  outputTokens: unknownCount,
  cachedInputTokens: unknownCount,
  reasoningTokens: unknownCount,
} satisfies SemanticUsage;

const reportedUsage = {
  inputTokens: { source: 'provider-reported', tokens: 1200 },
  outputTokens: { source: 'provider-reported', tokens: 300 },
  cachedInputTokens: { source: 'provider-reported', tokens: 1000 },
  reasoningTokens: { source: 'provider-reported', tokens: 0 },
} satisfies SemanticUsage;

const estimatedUsage = {
  inputTokens: { source: 'estimated', tokens: 900 },
  outputTokens: { source: 'estimated', tokens: 200 },
  cachedInputTokens: unknownCount,
  reasoningTokens: { source: 'estimated', tokens: 50 },
} satisfies SemanticUsage;

function modelEvent(
  sequence: number,
  phase: ModelEvent['phase'],
  observation: Observation,
): ModelEvent {
  return {
    ...envelope,
    eventId: `model-event-${sequence}`,
    observationId: `dispatch-${sequence}`,
    sequence,
    phase,
    kind: 'model',
    observation,
  };
}

/** A subscription, called directly: quota is measured, and nothing was charged per call. */
export const subscriptionDirect = modelEvent(1, 'committed', {
  provider: 'fixture-provider',
  model: 'fixture-model',
  outcome: 'succeeded',
  billing: 'plan',
  purpose: 'model-inference',
  connection: { scope: 'fixture-workspace', id: 'connection-subscription' },
  senderClaim: { runtime: 'local', enforcement: { boundary: 'host' } },
  usage: reportedUsage,
  modeledRetailValue: { basis: 'modeled', amount: '0.0123', currency: 'USD' },
  quota: {
    unit: 'requests',
    remaining: '0',
    limit: '500',
    window: 'day',
    observedAt: '2026-01-01T00:00:00.000Z',
  },
  evidence: [{ kind: 'host-meter', reference: { scope: 'fixture-evidence', id: 'meter-1' } }],
});

/** A subscription through a harness: the harness gave estimates and no quota. */
const subscriptionHarness = modelEvent(2, 'committed', {
  provider: 'fixture-provider',
  model: 'fixture-model',
  outcome: 'succeeded',
  billing: 'plan',
  purpose: 'agent-harness',
  senderClaim: { runtime: 'local' },
  usage: estimatedUsage,
});

/** A person's own key, called directly: the provider reported the charge. */
export const byokDirect = modelEvent(3, 'committed', {
  provider: 'fixture-provider',
  model: 'fixture-model',
  outcome: 'succeeded',
  billing: 'api-key',
  purpose: 'model-inference',
  connection: { scope: 'fixture-workspace', id: 'connection-byok' },
  senderClaim: {
    runtime: 'customer-managed',
    enforcement: { boundary: 'none' },
    worker: { scope: 'fixture-worker', id: 'worker-1' },
  },
  usage: reportedUsage,
  charge: { basis: 'authoritative', amount: '0.004200', currency: 'USD' },
  quota: {
    unit: 'currency',
    currency: 'EUR',
    remaining: '12.50',
    window: 'month',
    observedAt: '2026-01-01T00:00:00.000Z',
  },
  evidence: [
    { kind: 'provider-response', reference: { scope: 'fixture-evidence', id: 'response-1' } },
  ],
});

/** A person's own key through a harness, before the call finished. */
const byokHarness = modelEvent(4, 'provisional', {
  provider: 'fixture-provider',
  model: 'fixture-model',
  outcome: 'started',
  billing: 'api-key',
  purpose: 'agent-harness',
  senderClaim: { runtime: 'hosted' },
  usage: unknownUsage,
});

/** Platform billing through a gateway the sender names, with a measured charge of zero. */
export const platformDirect = modelEvent(5, 'committed', {
  provider: 'fixture-provider',
  model: 'fixture-model',
  outcome: 'succeeded',
  billing: 'platform',
  purpose: 'model-inference',
  connection: { scope: 'fixture-workspace', id: 'connection-platform' },
  senderClaim: {
    runtime: 'hosted',
    enforcement: {
      boundary: 'gateway',
      gateway: { scope: 'fixture-platform', id: 'gateway-1' },
    },
  },
  usage: reportedUsage,
  charge: { basis: 'authoritative', amount: '0', currency: 'USD' },
  modeledRetailValue: { basis: 'modeled', amount: '0.0150', currency: 'USD' },
  quota: {
    unit: 'credits',
    remaining: '99.5',
    limit: '100',
    window: 'billing-period',
    observedAt: '2026-01-01T00:00:00.000Z',
  },
  evidence: [
    { kind: 'gateway-record', reference: { scope: 'fixture-evidence', id: 'gateway-record-1' } },
    { kind: 'price-catalog', reference: { scope: 'fixture-evidence', id: 'catalog-2026-01' } },
  ],
});

/** Platform billing through a harness that failed with unknown usage and no amounts. */
export const platformHarness = modelEvent(6, 'committed', {
  provider: 'fixture-provider',
  model: 'fixture-model',
  outcome: 'failed',
  billing: 'platform',
  purpose: 'agent-harness',
  senderClaim: { runtime: 'hosted', worker: { scope: 'fixture-worker', id: 'worker-2' } },
  usage: unknownUsage,
});

/** A local model, called directly: nothing is billed. */
const localDirect = modelEvent(7, 'committed', {
  provider: 'fixture-local',
  model: 'fixture-model',
  outcome: 'succeeded',
  billing: 'none',
  purpose: 'model-inference',
  senderClaim: { runtime: 'local', enforcement: { boundary: 'none' } },
  usage: reportedUsage,
});

/** A local model through a harness that estimates its tokens. */
export const localHarness = modelEvent(8, 'committed', {
  provider: 'fixture-local',
  model: 'fixture-model',
  outcome: 'succeeded',
  billing: 'none',
  purpose: 'agent-harness',
  senderClaim: { runtime: 'local' },
  usage: estimatedUsage,
});

/** A plan's five-hour window as a harness reads it: a remaining share and when it resets. */
export const planWindow = modelEvent(12, 'committed', {
  provider: 'fixture-provider',
  model: 'fixture-model',
  outcome: 'succeeded',
  billing: 'plan',
  purpose: 'agent-harness',
  senderClaim: { runtime: 'local' },
  usage: unknownUsage,
  quota: {
    unit: 'percent',
    remaining: '62.5',
    window: { minutes: 300 },
    observedAt: '2026-01-01T00:00:00.000Z',
    resetsAt: '2026-01-01T05:00:00.000Z',
  },
});

export const modelEvents = [
  subscriptionDirect,
  subscriptionHarness,
  byokDirect,
  byokHarness,
  platformDirect,
  platformHarness,
  localDirect,
  localHarness,
] satisfies SemanticEventV2[];

export const goldenEvents = [
  ...modelEvents,
  {
    ...envelope,
    eventId: 'tool-event-9',
    observationId: 'tool-9',
    sequence: 9,
    phase: 'committed',
    kind: 'tool',
    observation: { name: 'price-check', outcome: 'denied' },
  },
  {
    ...envelope,
    eventId: 'approval-event-10',
    observationId: 'approval-10',
    sequence: 10,
    phase: 'committed',
    kind: 'approval',
    observation: { approvalId: 'approval-10', decision: 'approved' },
  },
  {
    ...envelope,
    eventId: 'artifact-event-11',
    observationId: 'artifact-11',
    sequence: 11,
    phase: 'committed',
    kind: 'artifact',
    observation: { artifactId: 'artifact-11', mediaType: 'application/json', byteLength: 64 },
  },
  planWindow,
] satisfies SemanticEventV2[];
