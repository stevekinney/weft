import { describe, expect, it } from 'bun:test';

import {
  rejectionOf,
  throwingRejectionOf,
} from '../../../test-support/embedded/testing/src/helpers/promise-outcome.ts';
import { buildInternalRealmManifest } from '../../worker/manifest/internal-realm.ts';
import { WORKER_PROTOCOL_VERSION } from '../worker-protocol.ts';
import { FakeRealm, type FakeRealmActivation } from './fake-realm.test-support.ts';
import { RealmEnvelopeMismatchError, type RealmTurnEnvelope } from './realm-protocol.ts';

function fakeRealm(
  overrides: Partial<{
    isReferenced: () => boolean;
    maxRestarts: number;
    expectedWorkflowTypes: readonly string[];
    expectedArtifactDigest: string;
  }> = {},
): FakeRealm {
  return new FakeRealm({
    isReferenced: overrides.isReferenced ?? (() => true),
    maxRestarts: overrides.maxRestarts ?? 3,
    expectedWorkflowTypes: overrides.expectedWorkflowTypes ?? ['order-workflow'],
    ...(overrides.expectedArtifactDigest === undefined
      ? {}
      : { expectedArtifactDigest: overrides.expectedArtifactDigest }),
  });
}

const activation: FakeRealmActivation = {
  workflowRevision: 'revision-a',
  realmGeneration: 'generation-1',
  executionToken: 'token-1',
};

function turn(overrides: Partial<RealmTurnEnvelope> = {}): RealmTurnEnvelope {
  return { ...activation, turnId: 1, ...overrides };
}

async function readyAndActive(realm: FakeRealm, realmGeneration = 'generation-1'): Promise<void> {
  const outcome = await realm.sendReady(realm.buildReadyMessage(realmGeneration));
  expect(outcome.ok).toBe(true);
  realm.activate({ ...activation, realmGeneration });
}

describe('FakeRealm', () => {
  describe('ready-manifest validation gates Ready and turn execution', () => {
    it('cannot execute a turn while Warming, before any ready handshake', async () => {
      const realm = fakeRealm();
      expect(await throwingRejectionOf(realm.dispatchTurn(turn()))).toThrow(
        'Fake realm cannot accept a turn while warming',
      );
    });

    it('enters Crashed, not Ready, when the manifest is missing an expected workflow type', async () => {
      const realm = fakeRealm({ expectedWorkflowTypes: ['order-workflow'] });
      const message = {
        type: 'ready',
        protocolVersion: (realm.buildReadyMessage('g1') as { protocolVersion: number })
          .protocolVersion,
        realmGeneration: 'g1',
        manifest: buildInternalRealmManifest(['a-different-workflow']),
      };

      const outcome = await realm.sendReady(message);

      expect(outcome.ok).toBe(false);
      expect(realm.lifecycle.state).toBe('crashed');
    });

    it('enters Crashed, not Ready, when the artifact digest disagrees despite matching per-type contracts', async () => {
      const realm = fakeRealm({
        expectedWorkflowTypes: ['order-workflow'],
        expectedArtifactDigest: 'sha256:expected-digest-that-will-not-match',
      });

      const outcome = await realm.sendReady(realm.buildReadyMessage('g1'));

      expect(outcome.ok).toBe(false);
      expect(!outcome.ok && outcome.error).toContain('artifact digest');
      expect(realm.lifecycle.state).toBe('crashed');
    });

    it('a realm cannot run user code (dispatchTurn) after failing its ready handshake', async () => {
      const realm = fakeRealm({ expectedWorkflowTypes: ['order-workflow'] });
      await realm.sendReady({
        type: 'ready',
        protocolVersion: WORKER_PROTOCOL_VERSION,
        realmGeneration: 'g1',
        manifest: buildInternalRealmManifest(['wrong-workflow']),
      });
      expect(realm.lifecycle.state).toBe('crashed');

      expect(await throwingRejectionOf(realm.dispatchTurn(turn()))).toThrow(
        'Fake realm cannot accept a turn while crashed',
      );
    });

    it('enters Ready, then Active, on a validated manifest and artifact digest', async () => {
      const manifest = buildInternalRealmManifest(['order-workflow']);
      const realm = fakeRealm({
        expectedWorkflowTypes: ['order-workflow'],
        expectedArtifactDigest: manifest.deployment.artifactDigest,
      });

      const outcome = await realm.sendReady(realm.buildReadyMessage('g1'));
      expect(outcome.ok).toBe(true);
      expect(realm.lifecycle.state).toBe('ready');

      realm.activate({ ...activation, realmGeneration: 'g1' });
      expect(realm.lifecycle.state).toBe('active');
    });
  });

  describe('wrong revision, realm generation, execution token, or turn ID is rejected', () => {
    it('rejects a turn with the wrong workflowRevision', async () => {
      const realm = fakeRealm();
      await readyAndActive(realm);
      expect(
        await rejectionOf(realm.dispatchTurn(turn({ workflowRevision: 'revision-b' }))),
      ).toBeInstanceOf(RealmEnvelopeMismatchError);
      expect(realm.pendingTurnCount).toBe(0);
    });

    it('rejects a turn with the wrong realmGeneration', async () => {
      const realm = fakeRealm();
      await readyAndActive(realm, 'generation-1');
      expect(
        await rejectionOf(realm.dispatchTurn(turn({ realmGeneration: 'generation-stale' }))),
      ).toBeInstanceOf(RealmEnvelopeMismatchError);
      expect(realm.pendingTurnCount).toBe(0);
    });

    it('rejects a turn with the wrong executionToken', async () => {
      const realm = fakeRealm();
      await readyAndActive(realm);
      expect(
        await rejectionOf(realm.dispatchTurn(turn({ executionToken: 'wrong-token' }))),
      ).toBeInstanceOf(RealmEnvelopeMismatchError);
      expect(realm.pendingTurnCount).toBe(0);
    });

    it('rejects an out-of-order turnId', async () => {
      const realm = fakeRealm();
      await readyAndActive(realm);
      expect(await rejectionOf(realm.dispatchTurn(turn({ turnId: 2 })))).toBeInstanceOf(
        RealmEnvelopeMismatchError,
      );
      expect(realm.pendingTurnCount).toBe(0);
    });

    it('accepts a correctly sequenced turn and settles it through acceptResult', async () => {
      const realm = fakeRealm();
      await readyAndActive(realm);
      const pending = realm.dispatchTurn(turn({ turnId: 1 }));
      expect(realm.pendingTurnCount).toBe(1);

      const accepted = realm.acceptResult(turn({ turnId: 1 }), 'the-result');
      expect(accepted).toEqual({ accepted: true, result: 'the-result' });
      expect(await pending).toBe('the-result');
      expect(realm.pendingTurnCount).toBe(0);
    });

    it('refuses a result for a turn that was never dispatched, or already settled', async () => {
      const realm = fakeRealm();
      await readyAndActive(realm);

      expect(realm.acceptResult(turn({ turnId: 7 }), 'stray')).toEqual({
        accepted: false,
        reason: 'unknown-turn',
      });

      const pending = realm.dispatchTurn(turn({ turnId: 1 }));
      realm.acceptResult(turn({ turnId: 1 }), 'first');
      expect(await pending).toBe('first');
      expect(realm.acceptResult(turn({ turnId: 1 }), 'duplicate')).toEqual({
        accepted: false,
        reason: 'unknown-turn',
      });
    });

    it('advances the expected turnId only after a turn is accepted for dispatch', async () => {
      const realm = fakeRealm();
      await readyAndActive(realm);
      const first = realm.dispatchTurn(turn({ turnId: 1 }));
      realm.acceptResult(turn({ turnId: 1 }), 'first');
      expect(await first).toBe('first');

      const second = realm.dispatchTurn(turn({ turnId: 2 }));
      realm.acceptResult(turn({ turnId: 2 }), 'second');
      expect(await second).toBe('second');
    });
  });

  describe('a result is fenced by the same envelope its turn was dispatched under', () => {
    it('rejects a result claiming the wrong workflowRevision for the pending turn', async () => {
      const realm = fakeRealm();
      await readyAndActive(realm);
      const pending = realm.dispatchTurn(turn({ turnId: 1 }));

      expect(() =>
        realm.acceptResult(turn({ turnId: 1, workflowRevision: 'revision-b' }), 'wrong-revision'),
      ).toThrow(RealmEnvelopeMismatchError);
      expect(realm.pendingTurnCount).toBe(1);

      realm.acceptResult(turn({ turnId: 1 }), 'the-real-result');
      expect(await pending).toBe('the-real-result');
    });

    it('rejects a result claiming the wrong realmGeneration for the pending turn', async () => {
      const realm = fakeRealm();
      await readyAndActive(realm);
      const pending = realm.dispatchTurn(turn({ turnId: 1 }));

      expect(() =>
        realm.acceptResult(turn({ turnId: 1, realmGeneration: 'generation-stale' }), 'stale-gen'),
      ).toThrow(RealmEnvelopeMismatchError);
      expect(realm.pendingTurnCount).toBe(1);

      realm.acceptResult(turn({ turnId: 1 }), 'the-real-result');
      expect(await pending).toBe('the-real-result');
    });

    it('rejects a result claiming the wrong executionToken for the pending turn', async () => {
      const realm = fakeRealm();
      await readyAndActive(realm);
      const pending = realm.dispatchTurn(turn({ turnId: 1 }));

      expect(() =>
        realm.acceptResult(turn({ turnId: 1, executionToken: 'wrong-token' }), 'wrong-token'),
      ).toThrow(RealmEnvelopeMismatchError);
      expect(realm.pendingTurnCount).toBe(1);

      realm.acceptResult(turn({ turnId: 1 }), 'the-real-result');
      expect(await pending).toBe('the-real-result');
    });

    it('a stale result surviving a crash/restart cannot resolve the fresh turn reusing the same turnId', async () => {
      const realm = fakeRealm();
      await readyAndActive(realm, 'generation-1');
      const staleDispatch = realm.dispatchTurn(
        turn({ turnId: 1, realmGeneration: 'generation-1' }),
      );

      // The realm crashes with its first turn still pending, and gets a
      // bounded restart — a fresh generation, but the turnId sequence starts
      // over at 1 again on `activate()`.
      realm.crash();
      expect(await throwingRejectionOf(staleDispatch)).toThrow();
      expect(realm.restart()).toEqual({ ok: true });
      await readyAndActive(realm, 'generation-2');

      const freshDispatch = realm.dispatchTurn(
        turn({ turnId: 1, realmGeneration: 'generation-2' }),
      );
      expect(realm.pendingTurnCount).toBe(1);

      // The old, pre-crash realm generation's answer to its own turnId-1
      // arrives late. It must not be able to resolve the fresh turn that
      // happens to share the same turnId under the new generation.
      expect(() =>
        realm.acceptResult(
          turn({ turnId: 1, realmGeneration: 'generation-1' }),
          'stale-generation-1-result',
        ),
      ).toThrow(RealmEnvelopeMismatchError);
      expect(realm.pendingTurnCount).toBe(1);

      realm.acceptResult(turn({ turnId: 1, realmGeneration: 'generation-2' }), 'fresh-result');
      expect(await freshDispatch).toBe('fresh-result');
    });
  });

  describe('a drained realm terminates and cannot emit an accepted late result', () => {
    it('refuses a new turn dispatch once draining', async () => {
      const realm = fakeRealm();
      await readyAndActive(realm);
      realm.beginDrain();

      expect(await throwingRejectionOf(realm.dispatchTurn(turn()))).toThrow(
        'Fake realm cannot accept a turn while draining',
      );
    });

    it('rejects a turn still pending at termination, and refuses to accept a result once terminated', async () => {
      const realm = fakeRealm();
      await readyAndActive(realm);
      const pending = realm.dispatchTurn(turn({ turnId: 1 }));
      expect(realm.pendingTurnCount).toBe(1);

      realm.beginDrain();
      realm.terminate();
      expect(realm.lifecycle.state).toBe('terminated');

      expect(await throwingRejectionOf(pending)).toThrow(
        'Turn 1 was not accepted: realm-not-active',
      );
      expect(realm.pendingTurnCount).toBe(0);

      const lateResult = realm.acceptResult(turn({ turnId: 1 }), 'too-late');
      expect(lateResult).toEqual({ accepted: false, reason: 'realm-not-active' });
    });
  });

  describe('realm crash settles all pending turns and isolates sibling revisions', () => {
    it('settles every pending turn on this realm with a rejection when it crashes', async () => {
      const realm = fakeRealm();
      await readyAndActive(realm);
      const first = realm.dispatchTurn(turn({ turnId: 1 }));
      const second = realm.dispatchTurn(turn({ turnId: 2 }));
      expect(realm.pendingTurnCount).toBe(2);

      realm.crash();

      expect(realm.lifecycle.state).toBe('crashed');
      expect(realm.pendingTurnCount).toBe(0);
      // Both turns reject at the crash; observe them together so neither is
      // left without a handler while the other is awaited.
      const [firstRejection, secondRejection] = await Promise.all([
        throwingRejectionOf(first),
        throwingRejectionOf(second),
      ]);
      expect(firstRejection).toThrow();
      expect(secondRejection).toThrow();
    });

    it('does not touch a sibling realm (a different revision) pending turns when one realm crashes', async () => {
      const crashingRealm = fakeRealm();
      const siblingRealm = fakeRealm();
      await readyAndActive(crashingRealm, 'generation-crashing');
      await readyAndActive(siblingRealm, 'generation-sibling');

      const crashingTurn = crashingRealm.dispatchTurn(
        turn({ realmGeneration: 'generation-crashing' }),
      );
      const siblingTurn = siblingRealm.dispatchTurn(
        turn({ realmGeneration: 'generation-sibling' }),
      );

      crashingRealm.crash();

      expect(crashingRealm.lifecycle.state).toBe('crashed');
      expect(siblingRealm.lifecycle.state).toBe('active');
      expect(siblingRealm.pendingTurnCount).toBe(1);
      expect(await throwingRejectionOf(crashingTurn)).toThrow();

      const siblingAccepted = siblingRealm.acceptResult(
        turn({ turnId: 1, realmGeneration: 'generation-sibling' }),
        'sibling-still-fine',
      );
      expect(siblingAccepted).toEqual({ accepted: true, result: 'sibling-still-fine' });
      expect(await siblingTurn).toBe('sibling-still-fine');
    });
  });

  describe('bounded restart from Crashed, only when referenced', () => {
    it('restarts to Warming when referenced, and a fresh ready handshake can reach Active again', async () => {
      const realm = fakeRealm({ isReferenced: () => true, maxRestarts: 2 });
      await realm.sendReady({
        type: 'ready',
        protocolVersion: WORKER_PROTOCOL_VERSION,
        realmGeneration: 'g1',
        manifest: buildInternalRealmManifest(['wrong-workflow']),
      });
      expect(realm.lifecycle.state).toBe('crashed');

      expect(realm.restart()).toEqual({ ok: true });
      expect(realm.lifecycle.state).toBe('warming');

      const outcome = await realm.sendReady(realm.buildReadyMessage('g2'));
      expect(outcome.ok).toBe(true);
      realm.activate({ ...activation, realmGeneration: 'g2' });
      expect(realm.lifecycle.state).toBe('active');
    });

    it('refuses to restart an unreferenced crashed realm', async () => {
      const realm = fakeRealm({ isReferenced: () => false });
      await realm.sendReady({
        type: 'ready',
        protocolVersion: WORKER_PROTOCOL_VERSION,
        realmGeneration: 'g1',
        manifest: buildInternalRealmManifest(['wrong-workflow']),
      });

      expect(realm.restart()).toEqual({ ok: false, reason: 'unreferenced' });
      expect(realm.lifecycle.state).toBe('crashed');
    });
  });
});
