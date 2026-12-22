import { describe, expect, test } from 'bun:test';

import {
  applyWorkerPairing,
  authorizeWorkerPairing,
  decideWorkerPairing,
  observeWorkerPairing,
  parseWorkerPairingCommand,
  parseWorkerPairingCommandText,
  WORKER_PAIRING_LIFETIME_MS,
  WorkerPairingStatusSchema,
  type WorkerPairingRecord,
  type WorkerPairingStore,
} from './worker-contracts.ts';

const scopeId = '10000000-0000-4000-8000-000000000001';
const installationId = '10000000-0000-4000-8000-000000000002';
const attemptId = '10000000-0000-4000-8000-000000000003';
const ownerId = '10000000-0000-4000-8000-000000000004';
const keyId = '10000000-0000-4000-8000-000000000005';
const replacementKeyId = '10000000-0000-4000-8000-000000000006';
const unrelated = '10000000-0000-4000-8000-000000000007';
const destination = { scopeId, installationId, origin: 'https://control.example.test' };
const exchange = { ...destination, attemptId, version: 1, generation: 1 } as const;
const start = {
  kind: 'start',
  ...destination,
  version: 1,
  attemptId,
  previousGeneration: 0,
} as const;
const confirm = { ...exchange, kind: 'confirm' } as const;
const claim = { ...exchange, kind: 'claim' } as const;
const current = { ...destination, version: 1, generation: 1 } as const;
const machine = { ...destination, kind: 'machine', ownerId, attemptId, keyId } as const;
const owner = { ...destination, kind: 'owner', ownerId, attemptId } as const;
const now = 1_700_000_000_000;
const sentinel = 'sk-private-pairing-proof-never-echo';

function applied(result: ReturnType<typeof decideWorkerPairing>): WorkerPairingRecord {
  if (!result.ok) throw new Error(result.code);
  return result.record;
}

const pending = () => applied(decideWorkerPairing(undefined, start, machine, now));
const confirmed = () => applied(decideWorkerPairing(pending(), confirm, owner, now));
const active = () => applied(decideWorkerPairing(confirmed(), claim, machine, now));

function storeWith(
  record: WorkerPairingRecord,
  options: {
    loseResponse?: boolean;
    failBeforeCommit?: boolean;
    currentTime?: number;
    ownerStillAuthorized?: boolean;
  } = {},
) {
  let revision = 1;
  let stored = record;
  const read = () => ({ revision: String(revision), record: stored });
  const store: WorkerPairingStore = {
    load: async () => read(),
    commit: async (_key, expected, next, _actor, validBefore) => {
      if (options.failBeforeCommit) throw new Error(sentinel);
      if (
        String(revision) !== expected ||
        options.ownerStillAuthorized === false ||
        (validBefore !== undefined && (options.currentTime ?? now) >= validBefore)
      )
        return false;
      stored = next;
      revision += 1;
      if (options.loseResponse) throw new Error(sentinel);
      return true;
    },
  };
  return { store, read };
}

describe('the portable pairing exchange', () => {
  test('requires current owner confirmation and binds the intended machine and destination', () => {
    expect(decideWorkerPairing(pending(), claim, machine, now)).toEqual({
      ok: false,
      code: 'state',
    });
    const record = confirmed();
    for (const authority of [
      { ...machine, ownerId: unrelated },
      { ...machine, keyId: unrelated },
      { ...machine, attemptId: unrelated },
      { ...machine, installationId: unrelated },
      { ...machine, scopeId: unrelated },
      { ...machine, origin: 'https://other.example.test' },
    ]) {
      expect(decideWorkerPairing(record, claim, authority, now)).toEqual({
        ok: false,
        code: 'denied',
      });
    }
    expect(decideWorkerPairing(record, { ...claim, generation: 2 }, machine, now)).toEqual({
      ok: false,
      code: 'generation',
    });
    expect(decideWorkerPairing(record, claim, machine, now + WORKER_PAIRING_LIFETIME_MS)).toEqual({
      ok: false,
      code: 'expired',
    });
    expect(
      decideWorkerPairing(record, claim, machine, now + WORKER_PAIRING_LIFETIME_MS - 1).ok,
    ).toBe(true);
  });

  test('strictly parses commands and redacts private input, unknown fields and origin credentials', () => {
    const raw = JSON.stringify(start).replace(
      '"previousGeneration":0',
      '"previousGeneration":0,"previousGeneration":1',
    );
    expect(parseWorkerPairingCommandText(raw)).toEqual({
      ok: false,
      issues: [{ code: 'duplicate_key', path: [] }],
    });
    for (const input of [
      { ...start, version: 2 },
      { ...start, ownerId: sentinel },
      { ...start, [sentinel]: true },
      { ...start, origin: 'http://control.example.test' },
      { ...start, origin: `https://${sentinel}@control.example.test` },
      { ...start, origin: 'https://control.example.test/pair' },
    ]) {
      const parsed = parseWorkerPairingCommand(input);
      expect(parsed.ok).toBe(false);
      expect(JSON.stringify(parsed)).not.toContain(sentinel);
    }
  });

  test('two claimants loading one revision commit only once', async () => {
    const { store, read } = storeWith(confirmed());
    const results = await Promise.all([
      applyWorkerPairing(store, claim, machine, now),
      applyWorkerPairing(store, claim, machine, now),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results).toContainEqual({ ok: false, code: 'conflict' });
    expect(read()).toMatchObject({ revision: '2', record: { state: 'active' } });
    expect(await applyWorkerPairing(store, claim, machine, now)).toEqual({
      ok: false,
      code: 'state',
    });
  });

  test('rechecks current ownership and expiry on commit', async () => {
    for (const options of [
      { ownerStillAuthorized: false },
      { currentTime: now + WORKER_PAIRING_LIFETIME_MS },
    ]) {
      const { store, read } = storeWith(confirmed(), options);
      expect(await applyWorkerPairing(store, claim, machine, now)).toEqual({
        ok: false,
        code: 'conflict',
      });
      expect(read().revision).toBe('1');
    }
  });

  test('failed and ambiguous storage responses disclose nothing and allow authenticated recovery', async () => {
    const failed = storeWith(confirmed(), { failBeforeCommit: true });
    const lost = storeWith(confirmed(), { loseResponse: true });
    for (const fixture of [failed, lost]) {
      expect(await applyWorkerPairing(fixture.store, claim, machine, now)).toEqual({
        ok: false,
        code: 'unavailable',
      });
    }
    expect(failed.read().record.state).toBe('confirmed');
    const committed = lost.read().record;
    const status = observeWorkerPairing(committed, machine);
    expect(status).toEqual({ ...exchange, state: 'active' });
    expect(WorkerPairingStatusSchema.safeParse(status).success).toBe(true);
    expect(JSON.stringify(status)).not.toContain(keyId);
    expect(JSON.stringify(status)).not.toContain(ownerId);
    expect(observeWorkerPairing(committed, { ...machine, keyId: unrelated })).toBeUndefined();
    expect(await applyWorkerPairing(lost.store, claim, machine, now)).toEqual({
      ok: false,
      code: 'state',
    });
  });

  test('rotation fences the old generation and revocation requires a fresh approved attempt', () => {
    const before = active();
    const replacement = { ...machine, replacementKeyId };
    const rotated = applied(
      decideWorkerPairing(before, { ...current, kind: 'rotate' }, replacement, now),
    );
    const newMachine = { ...machine, keyId: replacementKeyId };
    expect(authorizeWorkerPairing(before, machine, 1)).toBe(true);
    expect(authorizeWorkerPairing(rotated, newMachine, 2)).toBe(true);
    expect(authorizeWorkerPairing(rotated, newMachine, 1)).toBe(false);
    expect(authorizeWorkerPairing(rotated, machine, 2)).toBe(false);
    const revoked = applied(
      decideWorkerPairing(rotated, { ...current, kind: 'revoke', generation: 2 }, owner, now),
    );
    expect(authorizeWorkerPairing(revoked, newMachine, 2)).toBe(false);
    const renewedAttempt = { ...start, attemptId: unrelated, previousGeneration: 2 };
    const renewedActor = { ...newMachine, attemptId: unrelated };
    expect(decideWorkerPairing(revoked, renewedAttempt, renewedActor, now)).toEqual({
      ok: false,
      code: 'state',
    });
    const renewalActor = { ...renewedActor, keyId: '10000000-0000-4000-8000-000000000008' };
    const renewal = applied(decideWorkerPairing(revoked, renewedAttempt, renewalActor, now));
    expect(renewal).toMatchObject({ generation: 3, state: 'pending' });
    expect(authorizeWorkerPairing(renewal, renewalActor, 3)).toBe(false);
  });
});
