import { describe, expect, test } from 'bun:test';
import { z } from 'zod';

import {
  compareSemanticEventOrder,
  semanticEventKey,
  SemanticEventSchema,
  semanticModelCallKey,
} from './semantic-events.ts';
import {
  readSemanticEvent,
  selectSemanticEventRevision,
  SEMANTIC_EVENT_REVISIONS,
  semanticAuthoritativeTokenUsage,
  SemanticEventV2Schema,
  verifySemanticGatewayClaim,
  type SemanticCharge,
  type SemanticEventV2,
  type SemanticModeledRetailValue,
} from './semantic-events-v2.ts';
import { parseWorkerRegistrationRequest } from './worker-contracts.ts';
import {
  parseModelConnection,
  type ConnectionBilling,
  type ConnectionPurpose,
  type ConnectionRuntime,
} from '../../../../test-support/embedded/model-connections/src/index.ts';

import v1Outcomes from './__fixtures__/semantic-event-outcomes-v1.json';
import v1Fixtures from './__fixtures__/semantic-events-v1.json';
import golden from './__fixtures__/semantic-events-v2.json';
import {
  byokDirect,
  goldenEvents,
  localHarness,
  modelEvents,
  planWindow,
  platformDirect,
  platformHarness,
  subscriptionDirect,
} from './semantic-events-v2.test-support.ts';
import { weftRegistrationRequest } from './worker-contracts.test-support.ts';

type Json = Record<string, unknown>;
type ModelEvent = (typeof modelEvents)[number];

const accepts = (input: unknown) => SemanticEventV2Schema.safeParse(input).success;
const observed = (event: ModelEvent, changes: Json) => ({
  ...event,
  observation: { ...event.observation, ...changes },
});
const counted = (source: 'provider-reported' | 'estimated', tokens: number) => ({ source, tokens });

describe('golden vectors', () => {
  test('the released JSON is exactly the typed events and parses unchanged', () => {
    const released: unknown = golden;
    expect(released).toEqual(goldenEvents);
    const parsed: unknown = SemanticEventV2Schema.array().parse(JSON.parse(JSON.stringify(golden)));
    expect(parsed).toEqual(golden);
  });

  test('cover each funding source with direct and harness execution', () => {
    const pairs = modelEvents.map(({ observation }) => [observation.billing, observation.purpose]);
    expect(pairs).toEqual(
      (['plan', 'api-key', 'platform', 'none'] as const).flatMap((billing) => [
        [billing, 'model-inference'],
        [billing, 'agent-harness'],
      ]),
    );
    expect(goldenEvents.map(({ kind }) => kind).slice(8)).toEqual([
      'tool',
      'approval',
      'artifact',
      'model',
    ]);
    expect(goldenEvents[11]).toBe(planWindow);
  });

  test('share the version 1 key, order and call identity helpers', () => {
    const [first, second] = [subscriptionDirect, byokDirect].map((event) =>
      SemanticEventV2Schema.parse(event),
    );
    expect(semanticEventKey('producer', first!)).toBe('["producer","model-event-1"]');
    expect(semanticModelCallKey('producer', subscriptionDirect)).toBe(
      '["producer","model-observations","model","dispatch-1"]',
    );
    expect(compareSemanticEventOrder(first!, second!)).toBeLessThan(0);
  });
});

/** Every way an old or new reader can meet a payload. `old` is the unchanged version 1 reader. */
const v1Model = v1Fixtures[0]!;
const withoutVersion = (event: Json) =>
  Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'version'));
const matrix: readonly (readonly [string, unknown, boolean, string])[] = [
  ...v1Fixtures.map((event) => [`v1 ${event.kind}`, event, true, '1'] as const),
  ...goldenEvents.map((event) => [`v2 ${event.kind}`, event, false, '2'] as const),
  ['v1 with a v2 field', observed(v1Model as never, { billing: 'plan' }), false, 'invalid-event'],
  ['v1 payload claiming 2', { ...v1Model, version: 2 }, false, 'invalid-event'],
  ['v2 payload claiming 1', { ...subscriptionDirect, version: 1 }, false, 'invalid-event'],
  ['v1 without a revision', withoutVersion(v1Model), false, 'missing-revision'],
  ['v2 without a revision', withoutVersion(subscriptionDirect), false, 'missing-revision'],
  ['inherited revision', Object.create(v1Model), false, 'missing-revision'],
  ['text revision', { ...v1Model, version: '2' }, false, 'malformed-revision'],
  ['fractional revision', { ...v1Model, version: 1.5 }, false, 'malformed-revision'],
  ['null revision', { ...v1Model, version: null }, false, 'malformed-revision'],
  ['zero revision', { ...v1Model, version: 0 }, false, 'malformed-revision'],
  ['negative revision', { ...v1Model, version: -1 }, false, 'malformed-revision'],
  ['future revision', { ...v1Model, version: 3 }, false, 'unsupported-revision'],
  ['not an object', 'event', false, 'not-an-object'],
  ['null', null, false, 'not-an-object'],
  ['an array', [v1Model], false, 'not-an-object'],
];

describe('old reader and dual reader matrix', () => {
  test.each(matrix)('%s', (_name, payload, oldAccepts, outcome) => {
    expect(SemanticEventSchema.safeParse(payload).success).toBe(
      // The old reader reads inherited members, which is frozen version 1 behavior.
      _name === 'inherited revision' ? true : oldAccepts,
    );
    const read = readSemanticEvent(payload);
    expect(read.ok ? String(read.revision) : read.code).toBe(outcome);
    const event: unknown = read.ok ? read.event : payload;
    expect(event).toEqual(payload);
  });

  test('lists the revisions it reads', () => {
    expect(SEMANTIC_EVENT_REVISIONS).toEqual([1, 2]);
  });

  test('refuses an accessor revision without calling it', () => {
    let calls = 0;
    const payload = Object.defineProperty({ ...v1Model }, 'version', {
      enumerable: true,
      get: () => {
        calls += 1;
        return 1;
      },
    });
    expect(readSemanticEvent(payload)).toMatchObject({ ok: false, code: 'malformed-revision' });
    expect(calls).toBe(0);
  });

  test('reads version 1 from own data only', () => {
    const payload = { ...v1Model, observation: Object.create(v1Model.observation) as unknown };
    expect(readSemanticEvent(payload)).toMatchObject({ ok: false, code: 'invalid-event' });
    const planted = JSON.stringify(v1Model).replace('{', '{"__proto__":{},');
    expect(readSemanticEvent(JSON.parse(planted))).toMatchObject({ ok: false });
  });
});

describe('producer opt-in', () => {
  test.each([
    [undefined, 1],
    [null, 1],
    [2, 1],
    ['2', 1],
    [{ 2: 2 }, 1],
    [[1], 1],
    [[1, 2], 2],
    [[2], 2],
    [['2', 1], 1],
    [[], undefined],
    [[3], undefined],
  ] as const)('advertised %p selects %p', (advertised, revision) => {
    expect(selectSemanticEventRevision(advertised)).toBe(revision);
  });

  test('does not read an inherited index of a sparse list', () => {
    const advertised: number[] = [];
    advertised.length = 1;
    Object.setPrototypeOf(advertised, Object.assign([2], {}));
    expect(selectSemanticEventRevision(advertised)).toBeUndefined();
  });
});

describe('token counts', () => {
  const usage = (changes: Json) =>
    observed(byokDirect, { usage: { ...byokDirect.observation.usage, ...changes } });

  test('keeps reported, estimated and unknown counts distinct through a commit', () => {
    const mixed = usage({
      inputTokens: counted('estimated', 10),
      outputTokens: { source: 'unknown' },
      cachedInputTokens: counted('provider-reported', 0),
      reasoningTokens: { source: 'unknown' },
    });
    for (const phase of ['provisional', 'committed']) {
      const parsed = SemanticEventV2Schema.parse({ ...mixed, phase });
      const observation: unknown = parsed.observation;
      expect(observation).toEqual(mixed.observation);
    }
    expect(semanticAuthoritativeTokenUsage(SemanticEventV2Schema.parse(mixed))).toStrictEqual({
      cachedInputTokens: 0,
    });
    expect(semanticAuthoritativeTokenUsage(localHarness)).toStrictEqual({});
    expect(semanticAuthoritativeTokenUsage(platformHarness)).toStrictEqual({});
  });

  test('a provisional or non-model event yields no authoritative count', () => {
    expect(semanticAuthoritativeTokenUsage({ ...byokDirect, phase: 'provisional' })).toStrictEqual(
      {},
    );
    expect(semanticAuthoritativeTokenUsage(goldenEvents[8]!)).toStrictEqual({});
  });

  test('never adds cached or reasoning subsets to the total', () => {
    expect(semanticAuthoritativeTokenUsage(byokDirect)).toStrictEqual({
      inputTokens: 1200,
      outputTokens: 300,
      cachedInputTokens: 1000,
      reasoningTokens: 0,
      totalTokens: 1500,
    });
  });

  test('omits a total it cannot state exactly', () => {
    const huge = SemanticEventV2Schema.parse(
      usage({
        inputTokens: counted('provider-reported', Number.MAX_SAFE_INTEGER),
        outputTokens: counted('provider-reported', 1000),
      }),
    );
    expect(semanticAuthoritativeTokenUsage(huge)).not.toHaveProperty('totalTokens');
    const half = SemanticEventV2Schema.parse(usage({ outputTokens: { source: 'unknown' } }));
    expect(semanticAuthoritativeTokenUsage(half)).not.toHaveProperty('totalTokens');
  });

  test.each([
    ['cachedInputTokens', 'inputTokens'],
    ['reasoningTokens', 'outputTokens'],
  ])('refuses %s larger than %s only when both are provider-reported', (subset, total) => {
    const sources = ['provider-reported', 'estimated', 'unknown'] as const;
    const count = (source: (typeof sources)[number], tokens: number) =>
      source === 'unknown' ? { source } : counted(source, tokens);
    for (const wholeSource of sources) {
      for (const partSource of sources) {
        const over = { [total]: count(wholeSource, 10), [subset]: count(partSource, 11) };
        const refused = wholeSource === 'provider-reported' && partSource === 'provider-reported';
        expect([wholeSource, partSource, accepts(usage(over))]).toEqual([
          wholeSource,
          partSource,
          !refused,
        ]);
        const equal = { [total]: count(wholeSource, 10), [subset]: count(partSource, 10) };
        expect(accepts(usage(equal))).toBe(true);
      }
    }
  });

  test('keeps a provider-reported cache count beside a lower input estimate', () => {
    const parsed = SemanticEventV2Schema.parse(
      usage({
        inputTokens: counted('estimated', 900),
        cachedInputTokens: counted('provider-reported', 1000),
      }),
    );
    expect(semanticAuthoritativeTokenUsage(parsed)).toMatchObject({ cachedInputTokens: 1000 });
  });

  test.each([
    -1,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '1',
    null,
  ])('refuses the count %p', (tokens) => {
    for (const field of Object.keys(byokDirect.observation.usage)) {
      expect(accepts(usage({ [field]: { source: 'estimated', tokens } }))).toBe(false);
    }
  });

  test('refuses a number on an unknown count, a counted source without one and a missing count', () => {
    expect(accepts(usage({ inputTokens: { source: 'unknown', tokens: 0 } }))).toBe(false);
    expect(accepts(usage({ inputTokens: { source: 'estimated' } }))).toBe(false);
    expect(accepts(usage({ inputTokens: { source: 'guessed', tokens: 1 } }))).toBe(false);
    expect(accepts(usage({ inputTokens: undefined }))).toBe(false);
    expect(accepts(observed(byokDirect, { usage: undefined }))).toBe(false);
  });
});

const money = (amount: unknown, ...currency: unknown[]) => ({
  amount,
  currency: currency.length === 0 ? 'USD' : currency[0],
});
const quota = (changes: Json) => ({
  unit: 'credits',
  remaining: '1',
  window: 'day',
  observedAt: '2026-01-01T00:00:00.000Z',
  ...changes,
});
const amountCarriers = [
  ['charge', (value: unknown) => ({ charge: { basis: 'authoritative', ...money(value) } })],
  [
    'modeled retail',
    (value: unknown) => ({ modeledRetailValue: { basis: 'modeled', ...money(value) } }),
  ],
  ['credit remaining', (value: unknown) => ({ quota: quota({ remaining: value }) })],
  ['credit limit', (value: unknown) => ({ quota: quota({ limit: value }) })],
  [
    'currency remaining',
    (value: unknown) => ({ quota: quota({ unit: 'currency', currency: 'USD', remaining: value }) }),
  ],
  [
    'currency limit',
    (value: unknown) => ({ quota: quota({ unit: 'currency', currency: 'USD', limit: value }) }),
  ],
] as const;

describe('amounts and quota', () => {
  test('a missing charge, price or quota stays absent', () => {
    const parsed = SemanticEventV2Schema.parse(platformHarness);
    for (const field of ['charge', 'modeledRetailValue', 'quota', 'evidence', 'connection']) {
      expect(parsed.observation).not.toHaveProperty(field);
    }
  });

  test('an explicit measured zero survives', () => {
    const charged = SemanticEventV2Schema.parse(platformDirect);
    expect(charged.observation).toMatchObject({ charge: { amount: '0' } });
    const spent = SemanticEventV2Schema.parse(subscriptionDirect);
    expect(spent.observation).toMatchObject({ quota: { remaining: '0' } });
  });

  test.each(amountCarriers)('%s takes only an exact bounded decimal string', (_name, carry) => {
    for (const amount of ['0', '0.0', '1.50', '999999999999999.999999999999']) {
      expect(accepts(observed(byokDirect, carry(amount)))).toBe(true);
    }
    for (const amount of [
      '1.0000000000001',
      '1000000000000000',
      '1e3',
      '1E3',
      '+1',
      '-1',
      '-0',
      '01',
      '00',
      '.5',
      '1.',
      '1,5',
      ' 1',
      '1\n',
      '',
      'NaN',
      1,
      null,
    ]) {
      expect(accepts(observed(byokDirect, carry(amount)))).toBe(false);
    }
  });

  test('requires a three-letter currency wherever money appears', () => {
    for (const currency of ['usd', 'US', 'USDX', '$', '', undefined]) {
      const amount = money('1', currency);
      for (const changes of [
        { charge: { basis: 'authoritative', ...amount } },
        { modeledRetailValue: { basis: 'modeled', ...amount } },
        { quota: quota({ unit: 'currency', currency }) },
      ]) {
        expect(accepts(observed(byokDirect, changes))).toBe(false);
      }
    }
  });

  test('a charge and a modeled value cannot be swapped on the wire or in the types', () => {
    const charge: SemanticCharge = { basis: 'authoritative', amount: '1', currency: 'USD' };
    const modeled: SemanticModeledRetailValue = { basis: 'modeled', amount: '1', currency: 'USD' };
    expect(accepts(observed(byokDirect, { charge: modeled }))).toBe(false);
    expect(accepts(observed(byokDirect, { modeledRetailValue: charge }))).toBe(false);
    // @ts-expect-error a modeled value is not a charge
    const wrongCharge: SemanticCharge = modeled;
    // @ts-expect-error a charge is not a modeled value
    const wrongModeled: SemanticModeledRetailValue = charge;
    expect([wrongCharge, wrongModeled]).toEqual([modeled, charge]);
  });

  test('keeps request and token quota whole, with a unit, window and observation time', () => {
    for (const unit of ['requests', 'tokens']) {
      expect(accepts(observed(byokDirect, { quota: quota({ unit }) }))).toBe(true);
      for (const value of ['1.5', '-1', '1000000000000000']) {
        expect(accepts(observed(byokDirect, { quota: quota({ unit, remaining: value }) }))).toBe(
          false,
        );
        expect(accepts(observed(byokDirect, { quota: quota({ unit, limit: value }) }))).toBe(false);
      }
    }
    for (const changes of [
      { unit: 'dollars' },
      { unit: undefined },
      { window: 'fortnight' },
      { window: undefined },
      { observedAt: '2026-01-01' },
      { observedAt: undefined },
      { remaining: undefined },
      { unit: 'credits', currency: 'USD' },
    ]) {
      expect(accepts(observed(byokDirect, { quota: quota(changes) }))).toBe(false);
    }
  });
});

const percent = (changes: Json) => quota({ unit: 'percent', remaining: '60', ...changes });
const withQuota = (value: unknown) => accepts(observed(byokDirect, { quota: value }));

describe('plan quota', () => {
  test('takes a remaining share from 0 to 100 as an exact decimal string', () => {
    for (const remaining of ['0', '0.5', '9', '99.999999999999', '100', '100.00']) {
      expect([remaining, withQuota(percent({ remaining }))]).toEqual([remaining, true]);
    }
    for (const remaining of ['100.000000000001', '101', '1000', '-1', '05', '1e1', 50]) {
      expect([remaining, withQuota(percent({ remaining }))]).toEqual([remaining, false]);
    }
  });

  test('has no limit on a percentage, whose whole is always 100', () => {
    expect(withQuota(percent({ limit: '100' }))).toBe(false);
  });

  test('states a window as whole minutes when it has no name', () => {
    for (const minutes of [1 + 1, 59, 61, 300, 1439, 1441, 10_081, 43_200]) {
      expect([minutes, withQuota(percent({ window: { minutes } }))]).toEqual([minutes, true]);
    }
    for (const window of ['minute', 'hour', 'day', 'week', 'month', 'billing-period']) {
      expect(withQuota(percent({ window }))).toBe(true);
    }
  });

  test.each([1, 60, 1440, 10_080])('refuses %d minutes, which has a name', (minutes) => {
    expect(withQuota(percent({ window: { minutes } }))).toBe(false);
  });

  test.each([0, -300, 1.5, Number.MAX_SAFE_INTEGER + 1, '300', undefined])(
    'refuses a window of %p minutes',
    (minutes) => {
      expect(withQuota(percent({ window: { minutes } }))).toBe(false);
    },
  );

  test('refuses a minute window with any other member', () => {
    expect(withQuota(percent({ window: { minutes: 300, name: 'day' } }))).toBe(false);
  });

  test('takes a reset time apart from the observation time, on every unit', () => {
    const resetsAt = '2026-01-01T05:00:00.000Z';
    for (const value of [
      percent({ resetsAt }),
      quota({ resetsAt }),
      quota({ unit: 'tokens', resetsAt }),
      quota({ unit: 'currency', currency: 'USD', resetsAt }),
    ]) {
      expect(withQuota(value)).toBe(true);
    }
    for (const wrong of ['2026-01-01', 1_767_243_600, null]) {
      expect(withQuota(percent({ resetsAt: wrong }))).toBe(false);
    }
  });

  test('the released plan vector states a five-hour percentage window', () => {
    expect(planWindow.observation).toMatchObject({
      billing: 'plan',
      quota: { unit: 'percent', window: { minutes: 300 } },
    });
    expect(accepts(planWindow)).toBe(true);
  });
});

/** Every `enum` and `const` of the wire, gathered under the property path that carries it. */
function enumerations(node: unknown, path = '', found = new Map<string, Set<unknown>>()) {
  if (node === null || typeof node !== 'object') return found;
  const schema = node as Json;
  const values = schema['const'] === undefined ? schema['enum'] : [schema['const']];
  if (Array.isArray(values)) {
    found.set(path, new Set([...(found.get(path) ?? []), ...(values as unknown[])]));
  }
  for (const [key, child] of Object.entries(schema)) {
    if (key === 'properties') {
      for (const [name, property] of Object.entries(child as Json)) {
        enumerations(property, path === '' ? name : `${path}.${name}`, found);
      }
    } else {
      enumerations(child, path, found);
    }
  }
  return found;
}

describe('released enumerations', () => {
  // A published format: adding or removing one of these values is a wire change.
  const released = {
    version: ['2'],
    kind: ['approval', 'artifact', 'model', 'tool'],
    phase: ['committed', 'provisional'],
    'identity.session.kind': ['session'],
    'identity.run.kind': ['agent-run'],
    'identity.execution.kind': ['execution'],
    'identity.execution.engine': ['temporal'],
    'identity.execution.reference.kind': ['workflow-execution'],
    'identity.operation.kind': ['operation'],
    'identity.operation.target.kind': ['agent-run', 'execution'],
    'identity.operation.target.engine': ['temporal'],
    'identity.operation.target.reference.kind': ['workflow-execution'],
    'identity.attempt.kind': ['attempt'],
    'identity.attempt.execution.kind': ['execution'],
    'identity.attempt.execution.engine': ['temporal'],
    'identity.attempt.execution.reference.kind': ['workflow-execution'],
    'identity.parent.relation': ['agent-child', 'workflow-child'],
    'identity.parent.reference.kind': ['agent-run', 'execution'],
    'identity.parent.reference.engine': ['temporal'],
    'identity.parent.reference.reference.kind': ['workflow-execution'],
    'observation.outcome': ['canceled', 'denied', 'failed', 'paused', 'started', 'succeeded'],
    'observation.decision': [
      'approved',
      'canceled',
      'denied',
      'expired',
      'rejected',
      'requested',
      'revoked',
      'superseded',
    ],
    'observation.billing': ['api-key', 'none', 'plan', 'platform'],
    'observation.purpose': ['agent-harness', 'model-inference'],
    'observation.senderClaim.runtime': ['customer-managed', 'hosted', 'local'],
    'observation.senderClaim.enforcement.boundary': ['gateway', 'host', 'none'],
    'observation.usage.inputTokens.source': ['estimated', 'provider-reported', 'unknown'],
    'observation.usage.outputTokens.source': ['estimated', 'provider-reported', 'unknown'],
    'observation.usage.cachedInputTokens.source': ['estimated', 'provider-reported', 'unknown'],
    'observation.usage.reasoningTokens.source': ['estimated', 'provider-reported', 'unknown'],
    'observation.charge.basis': ['authoritative'],
    'observation.modeledRetailValue.basis': ['modeled'],
    'observation.quota.unit': ['credits', 'currency', 'percent', 'requests', 'tokens'],
    'observation.quota.window': [
      'billing-period',
      'day',
      'hour',
      'minute',
      'month',
      'unspecified',
      'week',
    ],
    'observation.evidence.kind': [
      'gateway-record',
      'host-meter',
      'price-catalog',
      'provider-response',
      'provider-usage-report',
    ],
  };

  test('are exactly the released values', () => {
    const found = enumerations(z.toJSONSchema(SemanticEventV2Schema, { io: 'output' }));
    expect(
      Object.fromEntries(
        [...found].map(([path, values]) => [path, [...values].map(String).toSorted()]),
      ),
    ).toEqual(released);
  });

  test('tool outcomes and model outcomes stay apart', () => {
    expect(accepts(observed(byokDirect, { outcome: 'paused' }))).toBe(false);
  });
});

describe('sender claims and receiver verification', () => {
  const gateway = { scope: 'fixture-platform', id: 'gateway-1' };

  test('a gateway claim is unverified until the receiver authenticated that gateway', () => {
    expect(verifySemanticGatewayClaim(platformDirect, undefined)).toEqual({
      status: 'unverified',
      reason: 'producer-not-authenticated-as-gateway',
    });
    for (const other of [
      { ...gateway, id: 'gateway-2' },
      { ...gateway, scope: 'other' },
    ]) {
      expect(verifySemanticGatewayClaim(platformDirect, other)).toEqual({
        status: 'unverified',
        reason: 'gateway-mismatch',
      });
    }
    expect(verifySemanticGatewayClaim(platformDirect, gateway)).toEqual({
      status: 'verified',
      gateway,
    });
  });

  test('a hosted location or another boundary never verifies', () => {
    for (const event of [platformHarness, byokDirect, subscriptionDirect, goldenEvents[8]!]) {
      expect(verifySemanticGatewayClaim(event, gateway)).toEqual({
        status: 'unverified',
        reason: 'no-gateway-claim',
      });
    }
  });

  test.each(['verified', 'trusted', 'verification'])('no sender can state %s', (field) => {
    const claim = platformDirect.observation.senderClaim;
    expect(accepts({ ...platformDirect, [field]: true })).toBe(false);
    expect(accepts(observed(platformDirect, { [field]: true }))).toBe(false);
    expect(accepts(observed(platformDirect, { senderClaim: { ...claim, [field]: true } }))).toBe(
      false,
    );
    const enforcement = { ...claim.enforcement, [field]: true };
    expect(accepts(observed(platformDirect, { senderClaim: { ...claim, enforcement } }))).toBe(
      false,
    );
  });

  test('a gateway boundary names its gateway and no other boundary does', () => {
    const claim = (enforcement: Json) =>
      accepts(observed(platformDirect, { senderClaim: { runtime: 'hosted', enforcement } }));
    expect(claim({ boundary: 'gateway' })).toBe(false);
    expect(claim({ boundary: 'host', gateway })).toBe(false);
    expect(claim({ boundary: 'none', gateway })).toBe(false);
  });
});

/** The path of every object node, so each nesting level of each vector is probed. */
function objectPaths(value: unknown, path: (string | number)[] = []): (string | number)[][] {
  if (value === null || typeof value !== 'object') return [];
  const children = Object.entries(value).flatMap(([key, child]) =>
    objectPaths(child, [...path, Array.isArray(value) ? Number(key) : key]),
  );
  return Array.isArray(value) ? children : [path, ...children];
}

function atPath(
  event: unknown,
  path: (string | number)[],
  change: (node: Json) => unknown,
): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return change(event as Json);
  const copy = (Array.isArray(event) ? [...(event as unknown[])] : { ...(event as Json) }) as Json;
  copy[head] = atPath(copy[head], rest, change);
  return copy;
}

const planted = 'sk-planted-value-canary';
const plantedKey = 'sk-planted-key-canary';
const forbidden = [
  'unexpected',
  'apiKey',
  'authorization',
  'credential',
  'prompt',
  'messages',
  'completion',
  'arguments',
  'toolResult',
  'payload',
  'accountId',
  'email',
  'organizationId',
  plantedKey,
  'constructor',
  'toString',
];

function refusesSilently(payload: unknown): void {
  const read = readSemanticEvent(payload);
  expect(read.ok).toBe(false);
  // The dual reader echoes neither a planted value nor a planted key name.
  expect(JSON.stringify(read)).not.toContain('canary');
  // The raw schema error may name an unknown key, but never a value.
  const parsed = SemanticEventV2Schema.safeParse(payload);
  expect(parsed.success).toBe(false);
  expect(JSON.stringify(parsed.error)).not.toContain(planted);
}

describe('strictness at every level', () => {
  const nodes = goldenEvents.flatMap((event) =>
    objectPaths(event).map((path) => [event, path] as const),
  );

  test('probes every object of every golden vector', () => {
    expect(nodes.length).toBeGreaterThan(80);
    for (const [event, path] of nodes) {
      for (const field of forbidden) {
        refusesSilently(atPath(event, path, (node) => ({ ...node, [field]: planted })));
      }
      const proto = atPath(event, path, (node) =>
        Object.fromEntries([...Object.entries(node), ['__proto__', { planted }]]),
      );
      refusesSilently(proto);
    }
  });

  test('never reads inherited, accessor, hidden or symbol members at any level', () => {
    let calls = 0;
    for (const [event, path] of nodes) {
      for (const change of [
        (node: Json) => Object.create(node) as unknown,
        (node: Json) => ({ ...node, [Symbol('extra')]: planted }),
        (node: Json) => Object.defineProperty({ ...node }, 'hidden', { value: planted }),
        (node: Json) =>
          Object.defineProperty({ ...node }, 'unexpected', {
            enumerable: true,
            get: () => (calls += 1),
          }),
      ]) {
        expect(accepts(atPath(event, path, change))).toBe(false);
      }
    }
    expect(calls).toBe(0);
  });

  test('never calls an accessor on a known field', () => {
    let calls = 0;
    const payload = Object.defineProperty({ ...byokDirect }, 'phase', {
      enumerable: true,
      get: () => {
        calls += 1;
        return 'committed';
      },
    });
    expect(accepts(payload)).toBe(false);
    expect(calls).toBe(0);
  });

  test('refuses an accessor on an optional field instead of dropping it', () => {
    const observation = Object.defineProperty({ ...byokDirect.observation }, 'charge', {
      enumerable: true,
      get: () => byokDirect.observation.charge,
    });
    expect(accepts({ ...byokDirect, observation })).toBe(false);
  });

  test('refuses arrays with a hole or an extra field, and unbounded nesting', () => {
    const [entry] = byokDirect.observation.evidence!;
    const list = (evidence: unknown) => accepts(observed(byokDirect, { evidence }));
    expect(list([entry])).toBe(true);
    expect(list(Object.assign([entry], { prompt: planted }))).toBe(false);
    const holed: unknown[] = [];
    holed[1] = entry;
    expect(list(holed)).toBe(false);
    expect(list([])).toBe(false);
    expect(list(Array.from({ length: 8 }, () => entry))).toBe(true);
    expect(list(Array.from({ length: 9 }, () => entry))).toBe(false);
    const cycle: Json = { ...byokDirect };
    cycle['observation'] = cycle;
    expect(accepts(cycle)).toBe(false);
  });

  test('the schema alone takes only revision 2 and bounds each model field', () => {
    for (const version of [1, 3, '2', undefined]) {
      expect(accepts({ ...byokDirect, version })).toBe(false);
    }
    for (const field of ['provider', 'model']) {
      for (const label of ['', 'x'.repeat(129), 1, undefined]) {
        expect(accepts(observed(byokDirect, { [field]: label }))).toBe(false);
      }
    }
    expect(accepts(observed(byokDirect, { outcome: 'denied' }))).toBe(false);
    const reference = { scope: 'fixture-evidence', id: 'response-1' };
    expect(accepts(observed(byokDirect, { evidence: [{ kind: 'raw-payload', reference }] }))).toBe(
      false,
    );
  });

  test('tool, approval and artifact observations keep their version 1 rules', () => {
    const [tool, approval, artifact] = goldenEvents.slice(8, 11);
    for (const [event, observations] of [
      [tool, v1Outcomes.tools],
      [approval, v1Outcomes.approvals],
    ] as const) {
      for (const observation of observations) {
        expect(accepts({ ...event, observation })).toBe(true);
      }
    }
    expect(accepts({ ...artifact, observation: { artifactId: 'a', byteLength: -1 } })).toBe(false);
    expect(accepts({ ...tool, observation: { name: 'x', outcome: 'approved' } })).toBe(false);
  });
});

describe('opaque references', () => {
  const places = [
    ['connection', (reference: unknown) => observed(byokDirect, { connection: reference })],
    [
      'worker',
      (reference: unknown) =>
        observed(byokDirect, { senderClaim: { runtime: 'hosted', worker: reference } }),
    ],
    [
      'gateway',
      (reference: unknown) =>
        observed(byokDirect, {
          senderClaim: {
            runtime: 'hosted',
            enforcement: { boundary: 'gateway', gateway: reference },
          },
        }),
    ],
    [
      'evidence',
      (reference: unknown) =>
        observed(byokDirect, { evidence: [{ kind: 'host-meter', reference }] }),
    ],
  ] as const;
  const cases = [
    'a',
    'a.'.repeat(64),
    'worker.a:b_c-d',
    `${'a'.repeat(39)}:${'b'.repeat(39)}`,
    '550e8400-e29b-41d4-a716-446655440000',
    '',
    `${'a.'.repeat(64)}a`,
    'a'.repeat(40),
    '-a',
    '.a',
    'a b',
    'a/b',
    'https://example.test',
    'a\n',
    'é',
    'sk-abc',
    'pk_abc',
    'ghp_abc',
    'github_pat_abc',
    'xoxb-abc',
    'glpat-abc',
    'AKIAABCDEFGH',
    'ASIAABCDEFGH',
    'eyJabc',
    'abcdefgh.abcdefgh.abcdefgh',
  ];
  const workerAccepts = (id: string) =>
    parseWorkerRegistrationRequest({
      ...weftRegistrationRequest,
      connections: [
        {
          kind: 'model',
          reference: { scope: 'scope', id },
          summary: { label: 'x', availability: 'available' },
        },
      ],
    }).ok;

  test.each(places)('%s holds the Worker reference format in scope and id', (_name, place) => {
    for (const value of cases) {
      const expected = workerAccepts(value);
      expect([value, accepts(place({ scope: value, id: 'x' }))]).toEqual([value, expected]);
      expect([value, accepts(place({ scope: 'x', id: value }))]).toEqual([value, expected]);
    }
    expect(cases.filter(workerAccepts)).toHaveLength(5);
  });
});

describe('the model connection vocabulary', () => {
  // Each record must name every member of its type, so a new member there fails the type check.
  const billings = {
    'api-key': true,
    plan: true,
    platform: true,
    none: true,
  } satisfies Record<ConnectionBilling, true>;
  const runtimes = {
    local: true,
    hosted: true,
    'customer-managed': true,
  } satisfies Record<ConnectionRuntime, true>;
  const purposes = {
    'model-inference': true,
    'agent-harness': true,
  } satisfies Record<ConnectionPurpose, true>;
  type Wire = Extract<SemanticEventV2, { kind: 'model' }>['observation'];
  // The other direction: a member the wire adds fails these records' type check.
  const wireBillings: Record<Wire['billing'], true> = billings;
  const wireRuntimes: Record<Wire['senderClaim']['runtime'], true> = runtimes;
  const wirePurposes: Record<Wire['purpose'], true> = purposes;

  test('uses the descriptor words, and models funding and location separately', () => {
    for (const billing of Object.keys(wireBillings)) {
      for (const runtime of Object.keys(wireRuntimes)) {
        for (const purpose of Object.keys(wirePurposes)) {
          const event = observed(byokDirect, { billing, purpose, senderClaim: { runtime } });
          expect([billing, runtime, purpose, accepts(event)]).toEqual([
            billing,
            runtime,
            purpose,
            true,
          ]);
        }
      }
    }
    // The descriptor knows each word. Which of them may combine is its own rule, not the wire's.
    const descriptor = (changes: Json) =>
      parseModelConnection({
        version: 1,
        id: 'connection',
        workspace: 'workspace',
        owner: 'user',
        ownerId: 'user-1',
        audience: 'deployment',
        runtime: 'hosted',
        auth: 'api-key',
        billing: 'api-key',
        purpose: 'model-inference',
        revision: 0,
        ...changes,
      }).ok;
    for (const billing of Object.keys(wireBillings)) {
      const auth = billing === 'none' || billing === 'plan' ? billing : 'api-key';
      expect([billing, descriptor({ billing, auth })]).toEqual([billing, true]);
    }
    for (const runtime of Object.keys(wireRuntimes)) expect(descriptor({ runtime })).toBe(true);
    for (const purpose of Object.keys(wirePurposes)) expect(descriptor({ purpose })).toBe(true);
    for (const changes of [
      { billing: 'subscription' },
      { purpose: 'direct' },
      { senderClaim: { runtime: 'saas' } },
    ]) {
      expect(accepts(observed(byokDirect, changes))).toBe(false);
    }
  });
});

test('neither published leaf imports a provider, runtime, database or application', async () => {
  const transpiler = new Bun.Transpiler({ loader: 'ts' });
  for (const [leaf, allowed] of [
    ['./semantic-events.ts', ['zod']],
    ['./semantic-events-v2.ts', ['./semantic-events.ts', 'zod']],
  ] as const) {
    const source = await Bun.file(new URL(leaf, import.meta.url)).text();
    const imports = transpiler.scanImports(source).map(({ path }) => path);
    expect(imports.toSorted()).toEqual([...allowed]);
  }
});
