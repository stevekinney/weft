import { storageValuesEqual, type ConditionalBatchCondition } from '../interface.ts';
import {
  affectedRowCount,
  toBytea,
  toStorageValue,
  type BatchNetEffect,
} from './neon-value-mapping.ts';
import type { PostgresKeyValueQueries } from './postgres-key-value-queries.ts';
import type { PostgresPoolClient } from './postgres-pool.ts';

/**
 * The collapsed transaction-phase helpers for the Postgres storage adapters'
 * `batch()` and `conditionalBatch()`. Each phase runs as ONE statement regardless
 * of operation count, so a checkpoint commit no longer pays one round trip per
 * key. Split out of the storage class to keep that module under the size ceiling;
 * all run on a caller-supplied pinned-transaction `client`.
 *
 * @module storage/neon-batch
 */

/**
 * Evaluate every precondition with ONE `key = ANY($1)` read instead of one
 * `SELECT` per condition. Builds a key→value map from the single result, then
 * compares each condition's `expectedValue` against the current value (absent
 * key → `null`, which matches an expect-absent condition). Returns `true` only
 * when every condition holds. With no conditions, holds vacuously and issues no
 * query.
 */
export async function conditionsHold(
  client: PostgresPoolClient,
  queries: PostgresKeyValueQueries,
  conditions: ConditionalBatchCondition[],
): Promise<boolean> {
  if (conditions.length === 0) return true;

  const keys = conditions.map((condition) => condition.key);
  const result = await client.query(queries.selectValuesByKeys, [keys]);
  const currentByKey = new Map<string, Uint8Array>();
  for (const row of result.rows) {
    const raw = row['value'];
    if (raw !== null && raw !== undefined) {
      currentByKey.set(row['key'] as string, toStorageValue(raw));
    }
  }

  for (const condition of conditions) {
    const currentValue = currentByKey.get(condition.key) ?? null;
    if (!storageValuesEqual(currentValue, condition.expectedValue)) {
      return false;
    }
  }
  return true;
}

/** The keys whose condition asserts they are absent. */
export function keysConditionedAbsent(conditions: ConditionalBatchCondition[]): Set<string> {
  return new Set(
    conditions
      .filter((condition) => condition.expectedValue === null)
      .map((condition) => condition.key),
  );
}

/**
 * Write a resolved batch net effect with at most one upsert and one delete
 * statement — the put-set as a single `unnest`-driven multi-row upsert, the
 * delete-set as a single `key = ANY($1)` delete. The two key sets are disjoint
 * (see {@link resolveBatchNetEffect}), so the statements commute; each is
 * skipped when its set is empty. Every put is stamped with `writtenAt`, the
 * batch's one write time in milliseconds since the Unix epoch.
 */
export async function writeBatchNetEffect(
  client: PostgresPoolClient,
  queries: PostgresKeyValueQueries,
  netEffect: BatchNetEffect,
  writtenAt: number,
  insertOnlyKeys: ReadonlySet<string> = new Set(),
): Promise<boolean> {
  if (netEffect.puts.size > 0) {
    const keys: string[] = [];
    const values: Buffer[] = [];
    const absentKeys: string[] = [];
    const absentValues: Buffer[] = [];
    for (const [key, value] of netEffect.puts) {
      const target = insertOnlyKeys.has(key)
        ? { keys: absentKeys, values: absentValues }
        : { keys, values };
      target.keys.push(key);
      target.values.push(toBytea(value));
    }
    if (absentKeys.length > 0) {
      // A key conditioned absent is inserted, never overwritten: a plain writer that created it
      // after the condition read leaves the insert short, and the batch's precondition failed.
      const inserted = await client.query(queries.insertAbsentValuesByKeys, [
        absentKeys,
        absentValues,
        writtenAt,
      ]);
      if (affectedRowCount(inserted) !== absentKeys.length) return false;
    }
    if (keys.length > 0) {
      await client.query(queries.upsertValuesByKeys, [keys, values, writtenAt]);
    }
  }
  if (netEffect.deletes.size > 0) {
    await client.query(queries.deleteValuesByKeys, [[...netEffect.deletes]]);
  }
  return true;
}
