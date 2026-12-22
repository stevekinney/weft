import { snapshotOwnData } from './worker-contract-parse.ts';
import type { WorkerActivityRequest } from './worker-eligibility-types.ts';

/**
 * Copies a request into plain data the way the contract parsers read a payload: own enumerable data
 * properties only. Selection, re-checking and dispatch all read the request through this, so none of
 * them can see a field another one drops. A request with an inherited field, an accessor, a
 * non-enumerable property, a class instance or an explicit `undefined` value is `undefined` here and
 * refused by the caller.
 *
 * @module worker-request-snapshot
 */
export function readOwnActivityRequest(
  input: WorkerActivityRequest,
): WorkerActivityRequest | undefined {
  const snapshot = snapshotOwnData(input);
  return snapshot.ok ? (structuredClone(snapshot.value) as WorkerActivityRequest) : undefined;
}
