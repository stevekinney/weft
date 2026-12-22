import { describe, expect, test } from 'bun:test';

import {
  applyWorkerHeartbeat,
  evaluateWorkerFreshness,
  isWorkerActivityAccepted,
  isWorkerCapabilityGranted,
  parseWorkerHeartbeat,
  parseWorkerHeartbeatResponse,
  parseWorkerHeartbeatText,
  parseWorkerRegistrationRequest,
  parseWorkerRegistrationRequestText,
  parseWorkerRegistrationResponse,
  parseWorkerSessionRecord,
  parseWorkerSessionRecordText,
  planWorkerRegistration,
  supersedeWorkerSession,
  type WorkerContractIssueCode,
  type WorkerContractParseResult,
  type WorkerSessionRecord,
} from './worker-contracts.ts';

import {
  acceptedRegistrationResponse,
  canonicalExamples,
  heartbeat,
  sessionRecord,
  temporalRegistrationRequest,
  weftBrowserRegistrationRequest,
  weftDigestBuildRegistrationRequest,
  weftRegistrationRequest,
} from './worker-contracts.test-support.ts';

const sentinel = 'SENTINEL_9f3a7c1e';

/** A loose wire payload a test mutates; the named keys allow dot access. */
interface Payload {
  [key: string]: unknown;
  version?: unknown;
  activities?: unknown;
  deployment?: unknown;
  runtime?: unknown;
  engine?: unknown;
  connections?: unknown;
  capabilities?: unknown;
  workerId?: unknown;
  kind?: unknown;
  name?: unknown;
  buildId?: unknown;
  summary?: unknown;
  label?: unknown;
  protocolVersion?: unknown;
  taskQueue?: unknown;
  code?: unknown;
  supersedesGeneration?: unknown;
  lastSeenAt?: unknown;
  heartbeat?: unknown;
  capabilityGrants?: unknown;
  sequence?: unknown;
  accepted?: unknown;
  verifiedConnections?: unknown;
}

function clone<Value>(value: Value): Value {
  return JSON.parse(JSON.stringify(value)) as Value;
}

function mutable(value: unknown): Payload {
  return clone(value) as Payload;
}

function codes(result: WorkerContractParseResult<unknown>): WorkerContractIssueCode[] {
  return result.ok ? [] : result.issues.map(({ code }) => code);
}

function record(): WorkerSessionRecord {
  const parsed = parseWorkerSessionRecord(clone(sessionRecord));
  if (!parsed.ok) throw new Error('The canonical record must parse.');
  return parsed.value;
}

describe('round trips under one schema', () => {
  test('a Weft and a Temporal registration both parse and re-serialize unchanged', () => {
    for (const example of [weftRegistrationRequest, temporalRegistrationRequest]) {
      const parsed = parseWorkerRegistrationRequest(clone(example));
      expect(parsed.ok && parsed.value).toEqual(clone(example));
    }
  });

  test('the response, heartbeat and record round-trip', () => {
    expect(parseWorkerRegistrationResponse(clone(acceptedRegistrationResponse)).ok).toBe(true);
    expect(parseWorkerHeartbeat(clone(heartbeat)).ok).toBe(true);
    expect(parseWorkerSessionRecord(clone(sessionRecord)).ok).toBe(true);
    expect(
      parseWorkerRegistrationResponse({
        version: 1,
        kind: 'worker-registration-response',
        outcome: 'rejected',
        code: 'generation_conflict',
      }).ok,
    ).toBe(true);
    expect(
      parseWorkerHeartbeatResponse({
        version: 1,
        kind: 'worker-heartbeat-response',
        outcome: 'rejected',
        code: 'stale_sequence',
      }).ok,
    ).toBe(true);
  });

  test('the entry and its siblings import only zod and each other, so no engine, application or Node API reaches them', async () => {
    const files = [
      'worker-contracts',
      'worker-contract-schemas',
      'worker-contract-parse',
      'worker-eligibility',
      'worker-engine-adapter',
      'worker-session-checks',
      'worker-eligibility-types',
      'worker-request-snapshot',
      'worker-pairing',
    ];
    const transpiler = new Bun.Transpiler({ loader: 'ts' });
    const imports = new Set<string>();
    for (const file of files) {
      const text = await Bun.file(new URL(`./${file}.ts`, import.meta.url)).text();
      for (const { path } of transpiler.scanImports(text)) imports.add(path);
    }
    expect([...imports].toSorted()).toEqual([
      './worker-contract-parse.ts',
      './worker-contract-schemas.ts',
      './worker-eligibility-types.ts',
      './worker-eligibility.ts',
      './worker-engine-adapter.ts',
      './worker-pairing.ts',
      './worker-request-snapshot.ts',
      './worker-session-checks.ts',
      'zod',
    ]);
  });
});

describe('documentation', () => {
  test('each JSON example in the documentation is a canonical fixture and parses', async () => {
    const text = await Bun.file(
      new URL('../documentation/worker-contracts.md', import.meta.url),
    ).text();
    const blocks = [...text.matchAll(/```json\n([\s\S]*?)```/g)].map(
      ([, body]) => JSON.parse(body ?? '') as unknown,
    );
    expect(blocks).toEqual([
      weftRegistrationRequest,
      temporalRegistrationRequest,
      acceptedRegistrationResponse,
      heartbeat,
    ]);
    expect(parseWorkerRegistrationRequest(blocks[0]).ok).toBe(true);
    expect(parseWorkerRegistrationRequest(blocks[1]).ok).toBe(true);
    expect(parseWorkerRegistrationResponse(blocks[2]).ok).toBe(true);
    expect(parseWorkerHeartbeat(blocks[3]).ok).toBe(true);
  });
});

describe('capabilities', () => {
  test('a declared capability is not a grant, and an absent decision is not a denial', () => {
    const declared = weftRegistrationRequest.capabilities;
    expect(declared).toContain('cancellation');
    const grants = acceptedRegistrationResponse.capabilityGrants;
    expect(isWorkerCapabilityGranted(grants, 'model-access')).toBe(true);
    expect(isWorkerCapabilityGranted(grants, 'cancellation')).toBe(false);
    expect(isWorkerCapabilityGranted([], 'model-access')).toBe(false);
    expect(
      isWorkerCapabilityGranted(
        [{ capability: 'model-access', decision: 'denied' }],
        'model-access',
      ),
    ).toBe(false);
  });

  test('capability names outside the vocabulary are rejected, including inherited names', () => {
    for (const name of ['__proto__', 'constructor', 'toString', 'admin']) {
      const payload = mutable(weftRegistrationRequest);
      payload.capabilities = [name];
      expect(parseWorkerRegistrationRequest(payload).ok).toBe(false);
    }
  });
});

describe('versions', () => {
  test('an unsupported major is reported as a version problem, not as unknown keys', () => {
    const payload = mutable(weftRegistrationRequest);
    payload.version = 2;
    payload['addedInVersionTwo'] = true;
    expect(parseWorkerRegistrationRequest(payload)).toEqual({
      ok: false,
      issues: [{ code: 'unsupported_version', path: ['version'] }],
    });
  });

  test('a missing, textual or fractional version is invalid', () => {
    for (const version of ['1', 1.5, null]) {
      const payload = mutable(weftRegistrationRequest);
      payload.version = version;
      expect(codes(parseWorkerRegistrationRequest(payload))).toEqual(['invalid_version']);
    }
    const missing = mutable(weftRegistrationRequest);
    delete missing.version;
    expect(codes(parseWorkerRegistrationRequest(missing))).toEqual(['invalid_version']);
  });
});

describe('strict shapes', () => {
  test('unknown keys are rejected at every level, and the key name is never echoed', () => {
    const top = mutable(weftRegistrationRequest);
    top[sentinel] = 1;
    const nested = mutable(weftRegistrationRequest);
    (nested.engine as Payload)[sentinel] = 1;
    const deep = mutable(weftRegistrationRequest);
    ((deep.connections as Payload[])[0]!.summary as Payload)[sentinel] = 1;
    for (const payload of [top, nested, deep]) {
      const result = parseWorkerRegistrationRequest(payload);
      expect(codes(result)).toEqual(['unknown_key']);
      expect(JSON.stringify(result)).not.toContain(sentinel);
    }
  });

  test('a heartbeat cannot claim a scope, a capability grant, an activity or a concurrency', () => {
    for (const key of [
      'scope',
      'capabilityGrants',
      'grants',
      'activities',
      'concurrency',
      'lastSeenAt',
    ]) {
      const payload = mutable(heartbeat);
      payload[key] = key === 'scope' ? 'scope-other' : [];
      expect(codes(parseWorkerHeartbeat(payload))).toEqual(['unknown_key']);
    }
  });

  test('a registration request cannot assign scope, generation or last-seen time', () => {
    for (const key of ['scope', 'generation', 'lastSeenAt', 'registrationId']) {
      const payload = mutable(weftRegistrationRequest);
      payload[key] = 1;
      expect(codes(parseWorkerRegistrationRequest(payload))).toEqual(['unknown_key']);
    }
  });

  test('a kind belonging to another message is rejected', () => {
    const payload = mutable(heartbeat);
    payload.kind = 'worker-registration-request';
    expect(parseWorkerHeartbeat(payload).ok).toBe(false);
  });

  test('every required key, removed in turn, is rejected', () => {
    for (const [name, parse] of [
      ['weftRegistrationRequest', parseWorkerRegistrationRequest],
      ['temporalRegistrationRequest', parseWorkerRegistrationRequest],
      ['acceptedRegistrationResponse', parseWorkerRegistrationResponse],
      ['heartbeat', parseWorkerHeartbeat],
      ['sessionRecord', parseWorkerSessionRecord],
    ] as const) {
      const example = canonicalExamples[name] as Payload;
      const optional = new Set(['resumeGeneration', 'supersedesGeneration', 'lastObserved']);
      for (const key of Object.keys(example).filter((candidate) => !optional.has(candidate))) {
        const payload = mutable(example);
        delete payload[key];
        expect({ name, key, ok: parse(payload).ok }).toEqual({ name, key, ok: false });
      }
    }
  });

  test('contradictory records are rejected', () => {
    const supersedesSelf = mutable(acceptedRegistrationResponse);
    supersedesSelf.supersedesGeneration = 3;
    expect(parseWorkerRegistrationResponse(supersedesSelf).ok).toBe(false);

    const seenBeforeRegistered = mutable(sessionRecord);
    seenBeforeRegistered.lastSeenAt = 1;
    expect(parseWorkerSessionRecord(seenBeforeRegistered).ok).toBe(false);

    const rejectedWithGeneration = {
      version: 1,
      kind: 'worker-registration-response',
      outcome: 'rejected',
      code: 'invalid_registration',
      generation: 4,
    };
    expect(codes(parseWorkerRegistrationResponse(rejectedWithGeneration))).toEqual(['unknown_key']);

    const acceptedWithCode = mutable(acceptedRegistrationResponse);
    acceptedWithCode.code = 'invalid_registration';
    expect(codes(parseWorkerRegistrationResponse(acceptedWithCode))).toEqual(['unknown_key']);
  });

  test('a Temporal engine cannot carry Weft fields and the reverse', () => {
    const temporal = mutable(temporalRegistrationRequest);
    (temporal.engine as Payload).protocolVersion = 8;
    expect(parseWorkerRegistrationRequest(temporal).ok).toBe(false);
    const weft = mutable(weftRegistrationRequest);
    (weft.engine as Payload).taskQueue = 'activities';
    expect(parseWorkerRegistrationRequest(weft).ok).toBe(false);
  });
});

describe('duplicates and bounds', () => {
  test('duplicate activities, capabilities, connections and grants are rejected', () => {
    const activities = mutable(weftRegistrationRequest);
    activities.activities = ['sendEmail', 'sendEmail'];
    expect(codes(parseWorkerRegistrationRequest(activities))).toEqual(['duplicate']);

    const capabilities = mutable(weftRegistrationRequest);
    capabilities.capabilities = ['cancellation', 'cancellation'];
    expect(codes(parseWorkerRegistrationRequest(capabilities))).toEqual(['duplicate']);

    const connections = mutable(weftRegistrationRequest);
    const list = connections.connections as unknown[];
    connections.connections = [list[0], list[0]];
    expect(codes(parseWorkerRegistrationRequest(connections))).toEqual(['duplicate']);

    const grants = mutable(acceptedRegistrationResponse);
    grants.capabilityGrants = [
      { capability: 'model-access', decision: 'granted' },
      { capability: 'model-access', decision: 'denied' },
    ];
    expect(codes(parseWorkerRegistrationResponse(grants))).toEqual(['duplicate']);
  });

  test('numbers outside their range are rejected', () => {
    const cases: [Payload, string, unknown][] = [
      [mutable(weftRegistrationRequest), 'concurrency', 0],
      [mutable(weftRegistrationRequest), 'concurrency', 1001],
      [mutable(weftRegistrationRequest), 'concurrency', 1.5],
      [mutable(weftRegistrationRequest), 'resumeGeneration', 0],
      [mutable(heartbeat), 'sequence', 0],
      [mutable(heartbeat), 'sequence', -1],
      [mutable(heartbeat), 'generation', 0],
      [mutable(heartbeat), 'inFlight', 1001],
      [mutable(acceptedRegistrationResponse), 'registeredAt', -1],
      [mutable(acceptedRegistrationResponse), 'registeredAt', 5_000_000_000_000],
    ];
    for (const [payload, key, value] of cases) {
      payload[key] = value;
      const parse =
        'sequence' in payload
          ? parseWorkerHeartbeat
          : 'outcome' in payload
            ? parseWorkerRegistrationResponse
            : parseWorkerRegistrationRequest;
      expect({ key, value, ok: parse(payload).ok }).toEqual({ key, value, ok: false });
    }
    const interval = mutable(acceptedRegistrationResponse);
    interval.heartbeat = { intervalMilliseconds: 10, freshnessMilliseconds: 30_000 };
    expect(parseWorkerRegistrationResponse(interval).ok).toBe(false);
  });

  test('strings and arrays carry explicit bounds', () => {
    const longLabel = mutable(weftRegistrationRequest);
    (longLabel.runtime as Payload).name = 'a '.repeat(33);
    expect(codes(parseWorkerRegistrationRequest(longLabel))).toEqual(['too_long']);

    const longIdentifier = mutable(weftRegistrationRequest);
    longIdentifier.workerId = 'a.'.repeat(65);
    expect(codes(parseWorkerRegistrationRequest(longIdentifier))).toEqual(['too_long']);

    const manyActivities = mutable(weftRegistrationRequest);
    manyActivities.activities = Array.from({ length: 257 }, (_, index) => `activity${index}`);
    expect(codes(parseWorkerRegistrationRequest(manyActivities))).toEqual(['too_many']);

    const noActivities = mutable(weftRegistrationRequest);
    noActivities.activities = [];
    expect(parseWorkerRegistrationRequest(noActivities).ok).toBe(false);

    const manyConnections = mutable(weftRegistrationRequest);
    manyConnections.connections = Array.from({ length: 33 }, (_, index) => ({
      kind: 'model',
      reference: { scope: 'scope-main', id: `connection-${index}` },
      summary: { label: 'Model', availability: 'unknown' },
    }));
    expect(codes(parseWorkerRegistrationRequest(manyConnections))).toEqual(['too_many']);
  });

  test('the issue list is capped', () => {
    const payload = mutable(weftRegistrationRequest);
    payload.activities = Array.from({ length: 50 }, () => 'not a name');
    const result = parseWorkerRegistrationRequest(payload);
    expect(!result.ok && result.issues.length).toBe(20);
  });
});

describe('secrets, paths and executables', () => {
  const secrets = [
    'sk-live-0123456789abcdef',
    'ghp_0123456789abcdefghijklmnopqrstuvwxyz',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart',
    'Bearer abc.def',
    'AKIAIOSFODNN7EXAMPLE',
    'abcdefgh.ijklmnop.qrstuvwx',
    'https://user:pass@host.example/path',
    'a'.repeat(48),
  ];

  test('token-shaped values are rejected in identifiers, labels and activity names', () => {
    for (const secret of secrets) {
      const identifier = mutable(weftRegistrationRequest);
      identifier.workerId = secret;
      const label = mutable(weftRegistrationRequest);
      (label.connections as { summary: Payload }[])[0]!.summary.label = secret;
      const activity = mutable(weftRegistrationRequest);
      activity.activities = [secret];
      const deployment = mutable(weftRegistrationRequest);
      (deployment.deployment as Payload).buildId = secret;
      for (const payload of [identifier, label, activity, deployment]) {
        const result = parseWorkerRegistrationRequest(payload);
        expect(result.ok).toBe(false);
        expect(JSON.stringify(result)).not.toContain(secret);
      }
    }
  });

  test('a secret-shaped value is reported as such', () => {
    const payload = mutable(weftRegistrationRequest);
    (payload.runtime as Payload).version = 'sk-live-0123456789abcdef';
    expect(codes(parseWorkerRegistrationRequest(payload))).toEqual(['secret_shaped']);
  });

  test('local paths and executable text are rejected as labels and names', () => {
    for (const value of [
      '/Users/someone/project',
      '~/work',
      'C:\\Users\\x',
      '../escape',
      'a/../b',
    ]) {
      const label = mutable(weftRegistrationRequest);
      (label.deployment as Payload).name = value;
      expect(codes(parseWorkerRegistrationRequest(label))).toEqual(['local_path']);
    }
    for (const value of ['/bin/sh', 'rm -rf /', 'node script.js', 'a;b']) {
      const activity = mutable(weftRegistrationRequest);
      activity.activities = [value];
      expect(parseWorkerRegistrationRequest(activity).ok).toBe(false);
    }
    const control = mutable(weftRegistrationRequest);
    (control.runtime as Payload).name = 'bun\u0000';
    expect(parseWorkerRegistrationRequest(control).ok).toBe(false);
  });

  test('a connection carries a reference and a summary, and no command, address or credential', () => {
    for (const key of ['command', 'url', 'token', 'accountId', 'apiKey', 'environment']) {
      const payload = mutable(weftRegistrationRequest);
      (payload.connections as Payload[])[0]![key] = 'value';
      expect(codes(parseWorkerRegistrationRequest(payload))).toEqual(['unknown_key']);
    }
  });

  test('no canonical example contains a sentinel class of sensitive text', () => {
    const text = JSON.stringify(canonicalExamples);
    expect(text).not.toMatch(
      /token|secret|password|prompt|apikey|bearer|:\/\/|\/Users\/|\/home\//i,
    );
    expect(text.replace(/sha256:[0-9a-f]{64}/g, '')).not.toMatch(/[A-Za-z0-9+/_=-]{40,}/);
  });
});

describe('own properties only', () => {
  test('a payload that inherits its fields is rejected', () => {
    const inherited = Object.create(clone(weftRegistrationRequest)) as unknown;
    expect(parseWorkerRegistrationRequest(inherited).ok).toBe(false);
  });

  test('an inherited version does not count', () => {
    const own = mutable(heartbeat);
    delete own.version;
    const inherited = Object.assign(Object.create({ version: 1 }) as object, own);
    expect(codes(parseWorkerHeartbeat(inherited))).toEqual(['unsafe_shape']);
  });

  test('accessors, symbols, class instances and array extras are refused without being called', () => {
    let called = false;
    const accessor = mutable(heartbeat);
    Object.defineProperty(accessor, 'sequence', {
      enumerable: true,
      get() {
        called = true;
        return 5;
      },
    });
    expect(codes(parseWorkerHeartbeat(accessor))).toEqual(['unsafe_shape']);
    expect(called).toBe(false);

    const hidden = mutable(heartbeat);
    Object.defineProperty(hidden, 'sequence', { value: 5, enumerable: false });
    expect(codes(parseWorkerHeartbeat(hidden))).toEqual(['unsafe_shape']);

    const symbol = mutable(heartbeat);
    Object.defineProperty(symbol, Symbol('x'), { value: 1, enumerable: true });
    expect(codes(parseWorkerHeartbeat(symbol))).toEqual(['unsafe_shape']);

    class Heartbeat {
      readonly state = 'ready';
    }
    expect(codes(parseWorkerHeartbeat(Object.assign(new Heartbeat(), heartbeat)))).toEqual([
      'unsafe_shape',
    ]);

    const extra = mutable(weftRegistrationRequest);
    const activities = extra.activities as unknown[] & { extra?: string };
    activities.extra = 'x';
    expect(codes(parseWorkerRegistrationRequest(extra))).toEqual(['unsafe_shape']);
  });

  test('an own __proto__ key is an unknown key and never changes a prototype', () => {
    const text = JSON.stringify(heartbeat).replace('{', '{"__proto__":{"scope":"scope-other"},');
    const result = parseWorkerHeartbeat(JSON.parse(text));
    expect(codes(result)).toEqual(['unknown_key']);
    expect(({} as { scope?: string }).scope).toBeUndefined();
  });

  test('non-objects, oversized and deeply nested input are refused', () => {
    for (const input of [null, undefined, 1, 'text', [], () => 1]) {
      expect(codes(parseWorkerHeartbeat(input))).toEqual(['not_an_object']);
    }
    let nested: unknown = { version: 1 };
    for (let depth = 0; depth < 20; depth += 1) nested = { version: 1, child: nested };
    expect(codes(parseWorkerHeartbeat(nested))).toEqual(['unsafe_shape']);
    const wide = mutable(weftRegistrationRequest);
    wide.activities = Array.from({ length: 2000 }, (_, index) => `activity${index}`);
    expect(codes(parseWorkerRegistrationRequest(wide))).toEqual(['unsafe_shape']);
    const heavy = mutable(weftRegistrationRequest);
    heavy.activities = Array.from({ length: 1000 }, () => ['a', 'b', 'c', 'd', 'e']);
    expect(codes(parseWorkerRegistrationRequest(heavy))).toEqual(['unsafe_shape']);
    expect(codes(parseWorkerHeartbeat({ version: 1, n: Number.NaN }))).toEqual(['unsafe_shape']);
  });

  test('no error carries a value, key or nested sentinel, even from a throwing payload', () => {
    const payload = mutable(weftRegistrationRequest);
    payload.workerId = sentinel + '/path';
    payload.activities = [sentinel + ' sh'];
    payload[sentinel] = { [sentinel]: sentinel };
    (payload.engine as Payload).kind = sentinel;
    const result = parseWorkerRegistrationRequest(payload);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(sentinel);
  });
});

describe('generation and sequence', () => {
  const parsedHeartbeat = (overrides: Payload) => {
    const parsed = parseWorkerHeartbeat({ ...clone(heartbeat), ...overrides });
    if (!parsed.ok) throw new Error('The heartbeat must parse.');
    return parsed.value;
  };
  const now = 1_778_608_990_000;

  test('a newer sequence is accepted, gaps included, and only the server clock sets last seen', () => {
    const applied = applyWorkerHeartbeat(record(), parsedHeartbeat({ sequence: 9 }), now);
    expect(applied.ok && applied.record.lastSequence).toBe(9);
    expect(applied.ok && applied.record.lastSeenAt).toBe(now);
    expect(applied.ok && applied.record.scope).toBe('scope-main');
    expect(applied.ok && applied.record.grants).toEqual(record().grants);
    expect(applied.ok && applied.record.claims).toEqual(record().claims);
  });

  test('an equal or lower sequence is a replay', () => {
    for (const sequence of [4, 3, 1]) {
      expect(applyWorkerHeartbeat(record(), parsedHeartbeat({ sequence }), now)).toEqual({
        ok: false,
        code: 'stale_sequence',
      });
    }
  });

  test('a lower generation is stale and a higher one is unknown', () => {
    expect(
      applyWorkerHeartbeat(record(), parsedHeartbeat({ generation: 2, sequence: 99 }), now),
    ).toEqual({
      ok: false,
      code: 'stale_generation',
    });
    expect(
      applyWorkerHeartbeat(record(), parsedHeartbeat({ generation: 4, sequence: 99 }), now),
    ).toEqual({
      ok: false,
      code: 'unknown_generation',
    });
  });

  test('a heartbeat for another registration is refused', () => {
    expect(
      applyWorkerHeartbeat(record(), parsedHeartbeat({ registrationId: 'registration-2' }), now),
    ).toEqual({ ok: false, code: 'wrong_registration' });
  });

  test('a superseded or removed record refuses heartbeats, a draining one still accepts them', () => {
    const next = parsedHeartbeat({ sequence: 9 });
    expect(applyWorkerHeartbeat(supersedeWorkerSession(record()), next, now)).toEqual({
      ok: false,
      code: 'not_active',
    });
    expect(applyWorkerHeartbeat({ ...record(), lifecycle: 'removed' }, next, now)).toEqual({
      ok: false,
      code: 'not_active',
    });
    expect(applyWorkerHeartbeat({ ...record(), lifecycle: 'draining' }, next, now).ok).toBe(true);
  });

  test('a heartbeat never moves last seen backwards', () => {
    const applied = applyWorkerHeartbeat(record(), parsedHeartbeat({ sequence: 9 }), 5);
    expect(applied.ok && applied.record.lastSeenAt).toBe(record().lastSeenAt);
  });

  test('a new registration takes the next generation above the high-water mark and supersedes', () => {
    const current = record();
    expect(
      planWorkerRegistration({
        request: { workerId: 'worker-weft-1' },
        current,
        highWaterGeneration: 3,
      }),
    ).toEqual({ generation: 4, supersedesGeneration: 3, resumed: false });
    expect(
      planWorkerRegistration({
        request: { workerId: 'worker-weft-1', resumeGeneration: 2 },
        current,
        highWaterGeneration: 3,
      }).resumed,
    ).toBe(false);
  });

  test('a proven resume keeps generation, and a generation is never reused after removal', () => {
    const current = record();
    expect(
      planWorkerRegistration({
        request: { workerId: 'worker-weft-1', resumeGeneration: 3 },
        current,
        highWaterGeneration: 3,
      }),
    ).toEqual({ generation: 3, resumed: true });
    expect(
      planWorkerRegistration({
        request: { workerId: 'worker-weft-1', resumeGeneration: 3 },
        current: { ...current, lifecycle: 'removed' },
        highWaterGeneration: 7,
      }),
    ).toEqual({ generation: 8, resumed: false });
    expect(
      planWorkerRegistration({ request: { workerId: 'worker-other' }, highWaterGeneration: 0 }),
    ).toEqual({ generation: 1, resumed: false });
    expect(
      planWorkerRegistration({
        request: { workerId: 'worker-other', resumeGeneration: 3 },
        current,
        highWaterGeneration: 3,
      }),
    ).toEqual({ generation: 4, supersedesGeneration: 3, resumed: false });
  });
});

describe('server-authoritative acceptance', () => {
  test('a scheduler reads accepted activities and concurrency, not the claims', () => {
    const parsed = record();
    expect(parsed.claims.activities).toContain('chargeCard');
    expect(isWorkerActivityAccepted(parsed, 'sendEmail')).toBe(true);
    expect(isWorkerActivityAccepted(parsed, 'chargeCard')).toBe(false);
    expect(parsed.accepted.concurrency).toBe(8);
    expect(parsed.claims.concurrency).toBe(10);
  });

  test('an accepted activity outside the claims is rejected', () => {
    const payload = mutable(sessionRecord);
    (payload.accepted as Payload).activities = ['sendEmail', 'wireTransfer'];
    const result = parseWorkerSessionRecord(payload);
    expect(result).toEqual({
      ok: false,
      issues: [{ code: 'invalid_value', path: ['accepted', 'activities'] }],
    });
  });

  test('an accepted concurrency above the claim is rejected, and equal is allowed', () => {
    const above = mutable(sessionRecord);
    (above.accepted as Payload)['concurrency'] = 11;
    expect(parseWorkerSessionRecord(above)).toEqual({
      ok: false,
      issues: [{ code: 'invalid_value', path: ['accepted', 'concurrency'] }],
    });
    const equal = mutable(sessionRecord);
    (equal.accepted as Payload)['concurrency'] = 10;
    expect(parseWorkerSessionRecord(equal).ok).toBe(true);
  });

  test('a verified connection the Worker never claimed is rejected', () => {
    const payload = mutable(sessionRecord);
    (payload.accepted as Payload).verifiedConnections = [{ scope: 'scope-main', id: 'unclaimed' }];
    expect(parseWorkerSessionRecord(payload)).toEqual({
      ok: false,
      issues: [{ code: 'invalid_value', path: ['accepted', 'verifiedConnections'] }],
    });
  });

  test('accepted activities and verified connections reject duplicates and unknown keys', () => {
    const duplicate = mutable(sessionRecord);
    (duplicate.accepted as Payload).activities = ['sendEmail', 'sendEmail'];
    expect(parseWorkerSessionRecord(duplicate).ok).toBe(false);
    const extra = mutable(sessionRecord);
    (extra.accepted as Payload)['grants'] = [];
    expect(codes(parseWorkerSessionRecord(extra))).toEqual(['unknown_key']);
    const response = mutable(acceptedRegistrationResponse);
    response.verifiedConnections = [
      { scope: 'scope-main', id: 'a' },
      { scope: 'scope-main', id: 'a' },
    ];
    expect(codes(parseWorkerRegistrationResponse(response))).toEqual(['duplicate']);
  });
});

describe('digest build identifiers', () => {
  const digest = 'sha256:41d0e2c3a1b2d3e4f5061728394a5b6c7d8e9f00112233445566778899aabbcc';

  test('a Weft build identifier that is the artifact digest round-trips', () => {
    const parsed = parseWorkerRegistrationRequest(clone(weftDigestBuildRegistrationRequest));
    expect(parsed.ok && parsed.value).toEqual(clone(weftDigestBuildRegistrationRequest));
  });

  test('only the exact digest form is exempt: bare hex, token prefixes and wrong forms are refused', () => {
    const hex = digest.slice('sha256:'.length);
    for (const buildId of [
      hex,
      `sk-${hex}`,
      `ghp_${hex}`,
      `sha256:${hex}0`,
      `sha256:${hex.toUpperCase()}`,
      `sha256:${hex.slice(1)}`,
      `x sha256:${hex}`,
      `sha1:${hex}`,
    ]) {
      const payload = mutable(weftRegistrationRequest);
      (payload.deployment as Payload).buildId = buildId;
      const result = parseWorkerRegistrationRequest(payload);
      expect({ buildId, ok: result.ok }).toEqual({ buildId, ok: false });
    }
  });

  test('the digest exemption does not reach other labels', () => {
    const payload = mutable(weftRegistrationRequest);
    (payload.deployment as Payload).name = digest;
    expect(codes(parseWorkerRegistrationRequest(payload))).toEqual(['secret_shaped']);
  });
});

describe('Weft runtimes without a version', () => {
  test('a browser worker with an empty runtime version round-trips', () => {
    const parsed = parseWorkerRegistrationRequest(clone(weftBrowserRegistrationRequest));
    expect(parsed.ok && parsed.value.runtime).toEqual({ name: 'browser', version: '' });
  });

  test('an empty runtime name, sdk version or other label is still rejected', () => {
    const name = mutable(weftBrowserRegistrationRequest);
    (name.runtime as Payload).name = '';
    expect(parseWorkerRegistrationRequest(name).ok).toBe(false);
    const sdk = mutable(weftBrowserRegistrationRequest);
    sdk['sdkVersion'] = '';
    expect(parseWorkerRegistrationRequest(sdk).ok).toBe(false);
    const long = mutable(weftBrowserRegistrationRequest);
    (long.runtime as Payload).version = 'v'.repeat(65);
    expect(codes(parseWorkerRegistrationRequest(long))).toContain('too_long');
  });
});

describe('Temporal activity names', () => {
  test('names with colons and slashes are accepted', () => {
    for (const name of ['payments:charge', 'payments/charge', 'ns.payments:charge/v2']) {
      const payload = mutable(temporalRegistrationRequest);
      payload.activities = [name];
      expect({ name, ok: parseWorkerRegistrationRequest(payload).ok }).toEqual({ name, ok: true });
    }
  });

  test('separators cannot start, end, repeat or form a path', () => {
    for (const name of [
      ':charge',
      'charge:',
      'a::b',
      'a//b',
      'a/../b',
      'a/./b',
      '/charge',
      'a b',
    ]) {
      const payload = mutable(temporalRegistrationRequest);
      payload.activities = [name];
      expect({ name, ok: parseWorkerRegistrationRequest(payload).ok }).toEqual({ name, ok: false });
    }
  });
});

describe('raw JSON text', () => {
  test('a repeated key is rejected at the top level and at any depth, with a safe error', () => {
    const cases = [
      '{"version":1,"kind":"worker-heartbeat","generation":3,"generation":1}',
      '{"version":1,"engine":{"kind":"weft","kind":"weft"}}',
      '{"version":1,"connections":[{"summary":{"label":"a","label":"b"}}]}',
      '{"version":1,"a":{"b":1},"a":{"b":1}}',
      '{"version":1,"\\u0061":1,"a":2}',
      '{"version":1,"a":"\\"","a":2}',
    ];
    for (const text of cases) {
      expect(parseWorkerHeartbeatText(text)).toEqual({
        ok: false,
        issues: [{ code: 'duplicate_key', path: [] }],
      });
    }
  });

  test('equal keys in different objects, and quoted text that resembles keys, are not duplicates', () => {
    const text = JSON.stringify({ ...heartbeat, note: '{"a":1,"a":2}' });
    expect(codes(parseWorkerHeartbeatText(text))).toEqual(['unknown_key']);
    const escaped = '{"version":1,"a":"\\",\\"a\\":"}';
    expect(codes(parseWorkerHeartbeatText(escaped))).toContain('unknown_key');
    expect(codes(parseWorkerHeartbeatText(escaped))).not.toContain('duplicate_key');
    const repeated = JSON.stringify({ ...weftRegistrationRequest, activities: ['x', 'x'] });
    expect(codes(parseWorkerRegistrationRequestText(repeated))).toEqual(['duplicate']);
    const sibling = JSON.stringify(mutable(weftRegistrationRequest));
    expect(parseWorkerRegistrationRequestText(sibling).ok).toBe(true);
    const sessionText = JSON.stringify(sessionRecord);
    expect(parseWorkerSessionRecordText(sessionText).ok).toBe(true);
  });

  test('truncated, empty, non-text and oversized input is malformed', () => {
    const complete = JSON.stringify(heartbeat);
    for (const text of [complete.slice(0, -1), '', '{', '{"version":1,', 'nope']) {
      expect(parseWorkerHeartbeatText(text)).toEqual({
        ok: false,
        issues: [{ code: 'malformed_json', path: [] }],
      });
    }
    expect(codes(parseWorkerHeartbeatText(42 as unknown as string))).toEqual(['malformed_json']);
    expect(codes(parseWorkerHeartbeatText(' '.repeat(262_145) + complete))).toEqual([
      'malformed_json',
    ]);
  });

  test('text that parses is validated like a value, and its errors echo nothing', () => {
    expect(parseWorkerHeartbeatText(JSON.stringify(heartbeat)).ok).toBe(true);
    const text = JSON.stringify({ ...heartbeat, version: 2, [sentinel]: sentinel });
    const result = parseWorkerHeartbeatText(text);
    expect(codes(result)).toEqual(['unsupported_version']);
    expect(JSON.stringify(result)).not.toContain(sentinel);
    const duplicate = parseWorkerHeartbeatText(`{"version":1,"${sentinel}":1,"${sentinel}":2}`);
    expect(JSON.stringify(duplicate)).not.toContain(sentinel);
  });
});

describe('freshness', () => {
  const seen = sessionRecord.lastSeenAt;
  const window = sessionRecord.heartbeat.freshnessMilliseconds;

  test('fresh within one window, stale within three, unavailable beyond', () => {
    expect(evaluateWorkerFreshness(record(), seen + window)).toBe('fresh');
    expect(evaluateWorkerFreshness(record(), seen + window + 1)).toBe('stale');
    expect(evaluateWorkerFreshness(record(), seen + window * 3)).toBe('stale');
    expect(evaluateWorkerFreshness(record(), seen + window * 3 + 1)).toBe('unavailable');
  });

  test('a clock before last seen is fresh, and a replaced Worker is unavailable at once', () => {
    expect(evaluateWorkerFreshness(record(), 0)).toBe('fresh');
    expect(evaluateWorkerFreshness(supersedeWorkerSession(record()), seen)).toBe('unavailable');
    expect(evaluateWorkerFreshness({ ...record(), lifecycle: 'removed' }, seen)).toBe(
      'unavailable',
    );
  });
});
