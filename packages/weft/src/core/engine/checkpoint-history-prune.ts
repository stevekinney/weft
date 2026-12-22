/**
 * The automatic keep-last-N pruning of checkpoint history that runs after each checkpoint commit.
 * The on-demand, public prune is in `checkpoint-prune.ts`.
 *
 * @module core/engine/checkpoint-history-prune
 */

import { storageDeleteRange } from '../../embedded/storage/src/index.ts';
import { KEYS } from '../../storage/keys.ts';
import type { EngineInternals } from './internals.ts';

/**
 * Delete every checkpoint history entry that overflows the retention limit: the newest overflow
 * step and anything older. The prune runs after the commit and outside its batch, so a process
 * that stopped between the two leaves its entry behind; deleting the whole overflow range lets
 * the next commit take that entry too, where deleting only the newest one would keep it forever.
 */
export async function pruneCheckpointHistory(
  internals: EngineInternals,
  workflowId: string,
  currentStep: number,
): Promise<void> {
  const limit = internals.options.checkpointHistory;
  if (limit <= 0) return;

  const overflowStep = currentStep - limit;
  if (overflowStep < 1) return;

  await storageDeleteRange(internals.storage, `${KEYS.checkpoint(workflowId)}:`, {
    lte: KEYS.checkpointHistory(workflowId, overflowStep),
  });
}
