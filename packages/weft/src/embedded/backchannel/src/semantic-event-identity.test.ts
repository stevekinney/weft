import { describe, expect, test } from 'bun:test';

import {
  semanticEventKey,
  SemanticEventSchema,
  semanticModelCallKey,
  semanticModelCallResolution,
  semanticObservationKey,
} from './semantic-events.ts';

import fixtures from './__fixtures__/semantic-events-v1.json';

function parseModelEvent(fixture: unknown) {
  const event = SemanticEventSchema.parse(fixture);
  if (event.kind !== 'model') throw new Error('Expected a model fixture.');
  return event;
}

const provisional = parseModelEvent(fixtures[0]);
const committed = parseModelEvent(fixtures[1]);

/** A model event inside one operation and one exact execution, as a Worker attempt reports it. */
function withAttemptAndOperation(attemptId: string) {
  const toolEvent = SemanticEventSchema.parse(fixtures[2]);
  return parseModelEvent({
    ...provisional,
    identity: {
      ...toolEvent.identity,
      attempt: { ...toolEvent.identity.attempt!, id: attemptId },
      operation: {
        kind: 'operation',
        scope: 'operation-scope',
        id: 'operation-1',
        name: 'checkout',
        target: toolEvent.identity.execution!,
      },
    },
  });
}

describe('model call identity', () => {
  test('pins the serialized version 1 keys', () => {
    expect(semanticEventKey('scope', { eventId: 'event' })).toBe('["scope","event"]');
    expect(
      semanticObservationKey('scope', { streamId: 'stream', kind: 'model', observationId: 'call' }),
    ).toBe('["scope","stream","model","call"]');
    expect(semanticModelCallKey('scope', { streamId: 'stream', observationId: 'call' })).toBe(
      '["scope","stream","model","call"]',
    );
  });

  test('provisional and committed events share one call key and differ by event key', () => {
    expect(committed.observationId).toBe(provisional.observationId);
    expect(semanticModelCallKey('producer', provisional)).toBe(
      semanticModelCallKey('producer', committed),
    );
    expect(semanticEventKey('producer', provisional)).not.toBe(
      semanticEventKey('producer', committed),
    );
    const retransmission = SemanticEventSchema.parse(JSON.parse(JSON.stringify(committed)));
    expect(semanticEventKey('producer', retransmission)).toBe(
      semanticEventKey('producer', committed),
    );
  });

  test('a replay across Worker attempts resolves the same call', () => {
    const dispatch = withAttemptAndOperation('attempt-1');
    const replay = parseModelEvent({
      ...dispatch,
      eventId: 'retry-event',
      identity: {
        ...dispatch.identity,
        attempt: { ...dispatch.identity.attempt!, id: 'attempt-2' },
      },
    });
    expect(replay.identity.attempt?.id).not.toBe(dispatch.identity.attempt?.id);
    expect(semanticModelCallKey('producer', replay)).toBe(
      semanticModelCallKey('producer', dispatch),
    );
  });

  test('a second billable dispatch under the same operation cannot collide', () => {
    const dispatch = withAttemptAndOperation('attempt-1');
    const second = parseModelEvent({ ...dispatch, observationId: 'second-dispatch' });
    expect(second.identity.operation).toEqual(dispatch.identity.operation);
    expect(semanticModelCallKey('producer', second)).not.toBe(
      semanticModelCallKey('producer', dispatch),
    );
  });

  test('environments with identical client identifiers stay distinct', () => {
    expect(semanticModelCallKey('environment-a', provisional)).not.toBe(
      semanticModelCallKey('environment-b', provisional),
    );
    expect(semanticEventKey('environment-a', provisional)).not.toBe(
      semanticEventKey('environment-b', provisional),
    );
  });

  test('delimiter-like and Unicode identifiers cannot alias', () => {
    const keys = [
      semanticModelCallKey('a', { streamId: 'b', observationId: 'c' }),
      semanticModelCallKey('a,"b', { streamId: 'c', observationId: 'd' }),
      semanticModelCallKey('a', { streamId: 'b","model","c', observationId: 'd' }),
      semanticModelCallKey('a', { streamId: 'b', observationId: 'c","d' }),
      semanticModelCallKey('é', { streamId: 'b', observationId: 'c' }),
      semanticModelCallKey('e\u0301', { streamId: 'b', observationId: 'c' }),
      semanticModelCallKey('\u{1F426}', { streamId: 'b', observationId: 'c' }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  test('a call key never equals a different kind of observation key', () => {
    expect(semanticModelCallKey('producer', provisional)).not.toBe(
      semanticObservationKey('producer', { ...provisional, kind: 'tool' }),
    );
  });

  test('a missing dispatch identity is ambiguous and never authorizes another dispatch', () => {
    expect(semanticModelCallResolution('producer', { streamId: 'stream' })).toEqual({
      status: 'ambiguous',
      reason: 'missing-dispatch-identity',
      dispatchAuthorized: false,
    });
    expect(
      semanticModelCallResolution('producer', { streamId: 'stream', observationId: '' }).status,
    ).toBe('ambiguous');
    expect(semanticModelCallResolution('producer', provisional)).toEqual({
      status: 'identified',
      callKey: semanticModelCallKey('producer', provisional),
      dispatchAuthorized: false,
    });
  });

  test('a call resumed after a host restart resolves the same call key and resolution', () => {
    const beforeRestart = semanticModelCallResolution('producer', provisional);
    const afterRestart = semanticModelCallResolution('producer', {
      kind: 'model',
      streamId: provisional.streamId,
      observationId: provisional.observationId,
    });
    expect(afterRestart).toEqual(beforeRestart);
    expect(beforeRestart.status).toBe('identified');
  });

  test('a host that rotates streamId on restart creates a new call', () => {
    expect(semanticModelCallKey('producer', { streamId: 's1', observationId: 'gen-7' })).not.toBe(
      semanticModelCallKey('producer', { streamId: 's2', observationId: 'gen-7' }),
    );
  });

  test('a missing stream identity is ambiguous and never authorizes a dispatch', () => {
    for (const streamId of [undefined, '']) {
      expect(semanticModelCallResolution('producer', { streamId, observationId: 'gen-7' })).toEqual(
        {
          status: 'ambiguous',
          reason: 'missing-stream-identity',
          dispatchAuthorized: false,
        },
      );
    }
  });

  test('an event that is not a model call is ambiguous and never authorizes a dispatch', () => {
    const tool = SemanticEventSchema.parse(fixtures[2]);
    expect(semanticModelCallResolution('producer', tool)).toEqual({
      status: 'ambiguous',
      reason: 'not-a-model-call',
      dispatchAuthorized: false,
    });
    // @ts-expect-error a tool event is not a model call and has no call key
    semanticModelCallKey('producer', tool);
  });

  test('a new attempt never yields dispatch authorization beyond the original call', () => {
    const original = withAttemptAndOperation('attempt-1');
    const newAttempt = withAttemptAndOperation('attempt-2');
    expect(newAttempt.identity.attempt?.id).not.toBe(original.identity.attempt?.id);
    const first = semanticModelCallResolution('producer', original);
    const second = semanticModelCallResolution('producer', newAttempt);
    expect(second).toEqual(first);
    expect(second.dispatchAuthorized).toBe(false);
    const unidentified = semanticModelCallResolution('producer', {
      kind: 'model',
      streamId: newAttempt.streamId,
    });
    expect(unidentified.status).toBe('ambiguous');
    expect(unidentified.dispatchAuthorized).toBe(false);
  });
});
