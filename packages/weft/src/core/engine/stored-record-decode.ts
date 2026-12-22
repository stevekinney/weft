/**
 * Decoding of the stored rows a resume reads (a workflow's checkpoint and its event-log rows),
 * with the damage they can hold reported as one typed error. A truncated, garbage or malformed
 * row used to reach the caller as whatever the decoder threw (`RangeError`, `DecodeError`, a plain
 * `Error`), which no catch could tell from a bug and which `recoverAll()` could not contain to
 * the one run.
 *
 * @module core/engine/stored-record-decode
 */

import { KEYS } from '../../storage/keys.ts';
import { deserializeCheckpoint } from '../checkpoint.ts';
import { decode } from '../codec.ts';
import { SerializerNotRegisteredError } from '../codec/serializer-registry.ts';
import { PersistedDataCorruptError } from '../persisted-data-incompatible-error.ts';
import type { Checkpoint } from '../types.ts';
import { WeftError } from '../weft-error.ts';

/**
 * Run `read` over the bytes stored at `key`. A typed {@link WeftError} (an unknown schema
 * version, an undecodable extension value) passes through unchanged, because each already names
 * its cause, and so does a {@link SerializerNotRegisteredError}, because the bytes are intact and
 * the host only has to register the serializer; any other failure means the bytes are not what the key holds and becomes a
 * {@link PersistedDataCorruptError} for the key, with the decoder's error as its cause.
 */
function readStoredBytes<T>(key: string, bytes: Uint8Array, read: (bytes: Uint8Array) => T): T {
  try {
    return read(bytes);
  } catch (error) {
    if (error instanceof WeftError || error instanceof SerializerNotRegisteredError) throw error;
    const corrupt = new PersistedDataCorruptError(key);
    corrupt.cause = error;
    throw corrupt;
  }
}

/** Decode the checkpoint row stored for `workflowId`. */
export function deserializeStoredCheckpoint(
  workflowId: string,
  checkpointBytes: Uint8Array,
): Checkpoint {
  return readStoredBytes(KEYS.checkpoint(workflowId), checkpointBytes, (bytes) =>
    deserializeCheckpoint(bytes),
  );
}

/** Decode the event-log row (or the compaction watermark) stored at `key`. */
export function decodeStoredEventRow(key: string, bytes: Uint8Array): unknown {
  return readStoredBytes(key, bytes, decode);
}

/** Whether `error` reports damage to the checkpoint or an event-log row of `workflowId` itself. */
export function isRecoveryRecordCorruption(
  workflowId: string,
  error: unknown,
): error is PersistedDataCorruptError {
  return (
    error instanceof PersistedDataCorruptError &&
    (error.key === KEYS.checkpoint(workflowId) ||
      error.key.startsWith(KEYS.eventPrefix(workflowId)))
  );
}
