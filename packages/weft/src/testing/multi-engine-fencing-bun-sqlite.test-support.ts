/**
 * How a multi-engine fencing process opens the shared Bun SQLite store: one connection to the one
 * on-disk file every process of a scenario shares (COR-3053).
 *
 * @module testing/multi-engine-fencing-bun-sqlite.test-support
 */

import { BunSQLiteStorage } from '../embedded/storage-bun-sqlite/src/index.ts';
import type { OpenFencingStorage } from './multi-engine-fencing.test-support.ts';

/** Opens `location`, a SQLite file; the file is the scenario's own, so no scope is needed. */
export const openFencingStorage: OpenFencingStorage = (location) => new BunSQLiteStorage(location);
