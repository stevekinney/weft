import { describe, expect, test } from 'bun:test';

import {
  compareSemanticEventOrder,
  semanticEventKey,
  SemanticEventSchema,
  semanticObservationKey,
} from './semantic-events.ts';

import outcomes from './__fixtures__/semantic-event-outcomes-v1.json';
import fixtures from './__fixtures__/semantic-events-v1.json';

describe('semantic events version 1', () => {
  test('a native producer can serialize each observation through the leaf export', () => {
    const received: unknown = JSON.parse(JSON.stringify(fixtures));
    const parsed: unknown = SemanticEventSchema.array().parse(received);
    expect(parsed).toEqual(fixtures);
    expect(fixtures.map(({ kind }) => kind)).toEqual([
      'model',
      'model',
      'tool',
      'approval',
      'artifact',
    ]);
  });

  test('keeps application Run identity separate from an exact Temporal execution', () => {
    const native = SemanticEventSchema.parse(fixtures[0]);
    const product = SemanticEventSchema.parse(fixtures[3]);
    expect(native.identity.run).toBeUndefined();
    expect(product.identity.execution).toBeUndefined();
    const execution = native.identity.execution!;
    expect(
      SemanticEventSchema.safeParse({
        ...native,
        identity: {
          execution: {
            ...execution,
            reference: { ...execution.reference, kind: 'workflow-chain' },
          },
        },
      }).success,
    ).toBe(false);
    expect(SemanticEventSchema.safeParse({ ...native, identity: {} }).success).toBe(false);
  });

  test('round-trips tool and approval outcomes without conflating their meanings', () => {
    for (const [kind, observations] of [
      ['tool', outcomes.tools],
      ['approval', outcomes.approvals],
    ] as const) {
      const sample = fixtures.find((event) => event.kind === kind);
      const events = observations.map((observation, index) => ({
        ...sample,
        kind,
        eventId: `${kind}-outcome-${index}`,
        observationId: `${kind}-outcome-${index}`,
        sequence: index + 1,
        observation,
      }));
      const parsed: unknown = SemanticEventSchema.array().parse(JSON.parse(JSON.stringify(events)));
      expect(parsed).toEqual(events);
    }
    expect(
      SemanticEventSchema.safeParse({
        ...fixtures[0],
        observation: { ...fixtures[0]!.observation, outcome: 'denied' },
      }).success,
    ).toBe(false);
  });

  test('rejects attempts bound to a different exact Run', () => {
    const event = SemanticEventSchema.parse(fixtures[2]);
    const attempt = event.identity.attempt!;
    const otherRun = {
      ...attempt.execution,
      reference: { ...attempt.execution.reference, runId: '668f4898-f402-4ad4-9863-65a35c824cf0' },
    };
    expect(
      SemanticEventSchema.safeParse({
        ...event,
        identity: { ...event.identity, attempt: { ...attempt, execution: otherRun } },
      }).success,
    ).toBe(false);
  });

  test('keeps a committed observation separate from its provisional delivery', () => {
    const provisional = SemanticEventSchema.parse(fixtures[0]);
    const committed = SemanticEventSchema.parse(fixtures[1]);
    const resend = SemanticEventSchema.parse(JSON.parse(JSON.stringify(committed)));
    expect(semanticEventKey('producer-a', resend)).toBe(semanticEventKey('producer-a', committed));
    expect(semanticEventKey('producer-a', provisional)).not.toBe(
      semanticEventKey('producer-a', committed),
    );
    expect(semanticEventKey('producer-a', committed)).not.toBe(
      semanticEventKey('producer-b', committed),
    );
    expect(semanticObservationKey('producer-a', provisional)).toBe(
      semanticObservationKey('producer-a', committed),
    );
    expect(semanticObservationKey('producer-a', committed)).not.toBe(
      semanticObservationKey('producer-a', { ...committed, streamId: 'other-stream' }),
    );
    expect(semanticObservationKey('producer-a', committed)).not.toBe(
      semanticObservationKey('producer-a', { ...committed, kind: 'tool' }),
    );
  });

  test('orders events in one stream and rejects sequence conflicts', () => {
    const first = SemanticEventSchema.parse(fixtures[0]);
    const last = { ...SemanticEventSchema.parse(fixtures[1]), sequence: first.sequence + 8 };
    expect([last, first].toSorted(compareSemanticEventOrder)).toEqual([first, last]);
    expect(compareSemanticEventOrder(first, { ...first })).toBe(0);
    expect(() => compareSemanticEventOrder(first, { ...last, sequence: first.sequence })).toThrow(
      'Distinct events in the same stream cannot share a sequence.',
    );
    expect(() => compareSemanticEventOrder(first, { ...last, streamId: 'another' })).toThrow(
      'Events from different streams have no shared order.',
    );
  });

  test('preserves opaque identifiers without tuple collisions', () => {
    expect(semanticEventKey('producer', { eventId: 'Event' })).not.toBe(
      semanticEventKey('producer', { eventId: 'event' }),
    );
    expect(semanticEventKey('a:b', { eventId: 'c' })).not.toBe(
      semanticEventKey('a', { eventId: 'b:c' }),
    );
  });

  test('refuses content and credential fields at the wire boundary', () => {
    const names = ['prompt', 'completion', 'arguments', 'answer', 'contents'];
    for (const [index, event] of fixtures.entries()) {
      expect(
        SemanticEventSchema.safeParse({
          ...event,
          observation: { ...event.observation, [names[index]!]: 'fixture content' },
        }).success,
      ).toBe(false);
    }
    expect(
      SemanticEventSchema.safeParse({
        ...fixtures[0],
        identity: { ...fixtures[0]!.identity, authorizationKey: 'fixture secret' },
      }).success,
    ).toBe(false);
  });

  test('rejects unsupported versions, kinds, phases, and unsafe sequence counters', () => {
    const event = fixtures[0]!;
    for (const change of [
      { version: 2 },
      { kind: 'unknown' },
      { phase: 'final' },
      { sequence: 0 },
      { sequence: 1.5 },
      { sequence: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      expect(SemanticEventSchema.safeParse({ ...event, ...change }).success).toBe(false);
    }
  });
});
