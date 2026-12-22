/**
 * The ownership and support section of `weft doctor`: which ownership mode a store records, whether
 * its storage reports `conditionalBatch`, and which row of the supported-configurations registry
 * the store falls under. Read-only: it never writes the ownership marker.
 *
 * @module diagnostics/support
 */

import type { Storage } from '../embedded/storage/src/index.ts';
import { decodeOwnershipModeMarker } from '../core/engine/workflow-claim-codec.ts';
import { KEYS } from '../storage/keys.ts';
import {
  SUPPORTED_CONFIGURATIONS,
  gateCommand,
  type ConfigurationOwnership,
  type SupportedConfiguration,
} from '../supported-configurations.ts';
import type { OwnershipReport, SupportReport } from './types.ts';

/** Read the store's ownership marker and its storage's `conditionalBatch` capability. */
export async function collectOwnership(storage: Storage): Promise<OwnershipReport> {
  const raw = await storage.get(KEYS.ownershipModeMarker());
  const marker = raw === null ? null : decodeOwnershipModeMarker(raw);
  return {
    recordedMode: raw === null ? null : (marker?.mode ?? 'unreadable'),
    establishedAt: marker?.establishedAt ?? null,
    conditionalBatch: storage.capabilities().conditionalBatch,
  };
}

/**
 * The row a store falls under, given the adapter that holds it and the ownership mode recorded in
 * it (`'none'` when no marker is recorded). A combination no row names is the `unlisted` row, which
 * is Not claimed.
 */
function findSupportedConfiguration(
  storageAdapter: string | undefined,
  ownership: ConfigurationOwnership,
): SupportedConfiguration {
  const matched = SUPPORTED_CONFIGURATIONS.find(
    (row) =>
      row.ownership === ownership &&
      storageAdapter !== undefined &&
      row.storageAdapters.includes(storageAdapter),
  );
  const fallback = SUPPORTED_CONFIGURATIONS.find((row) => row.id === 'unlisted');
  if (matched !== undefined) return matched;
  if (fallback === undefined) throw new Error('The registry has no "unlisted" row.');
  return fallback;
}

/**
 * The registry row this store falls under. `storageAdapter` is the class name of the adapter that
 * holds the store (`weft doctor` opens Bun SQLite); without it no row but `unlisted` can match.
 * An unreadable marker is never matched: the engine refuses to open such a store.
 */
export function describeSupport(
  ownership: OwnershipReport,
  storageAdapter: string | undefined,
): SupportReport {
  const mode: ConfigurationOwnership | 'unreadable' = ownership.recordedMode ?? 'none';
  const row = findSupportedConfiguration(
    mode === 'unreadable' ? undefined : storageAdapter,
    mode === 'unreadable' ? 'none' : mode,
  );
  const mismatch =
    mode === 'unreadable'
      ? 'The ownership marker does not decode; Weft refuses to open this store.'
      : null;
  return {
    storageAdapter: storageAdapter ?? null,
    configuration: row.id,
    status: mismatch === null ? row.status : 'Not claimed',
    gates: [...row.gates],
    rerun: gateCommand(row),
    note: mismatch,
  };
}
