/**
 * Two Weft hosts cannot take ownership of the same run (COR-3053), on Bun SQLite: every row of
 * the fencing matrix with real Bun processes, each with its own connection to one on-disk file.
 * The suite is `multi-engine-fencing-scenarios.test-support.ts`; the Postgres variant is
 * `testing/weft-postgres/src/multi-engine-fencing-postgres.integration.test.ts`.
 */

import { join } from 'node:path';

import { openFencingStorage } from './multi-engine-fencing-bun-sqlite.test-support.ts';
import { defineFencingSuite } from './multi-engine-fencing-scenarios.test-support.ts';

await defineFencingSuite({
  backend: 'bun-sqlite',
  location: (directory) => join(directory, 'weft.db'),
  storageModule: new URL('./multi-engine-fencing-bun-sqlite.test-support.ts', import.meta.url).href,
  open: openFencingStorage,
});
