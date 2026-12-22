import {
  parseStrict,
  parseStrictText,
  type WorkerContractParseResult,
} from './worker-contract-parse.ts';
import {
  WorkerHeartbeatResponseSchema,
  WorkerHeartbeatSchema,
  WorkerRegistrationRequestSchema,
  WorkerRegistrationResponseSchema,
  WorkerSessionRecordSchema,
  type WorkerCapability,
  type WorkerCapabilityGrant,
  type WorkerHeartbeat,
  type WorkerHeartbeatRejection,
  type WorkerHeartbeatResponse,
  type WorkerRegistrationRequest,
  type WorkerRegistrationResponse,
  type WorkerSessionRecord,
} from './worker-contract-schemas.ts';

/**
 * Version 1 of the portable Worker contract: the data a Worker host (a Weft worker or a Temporal
 * Activity host) and a control plane exchange to register, stay alive and be replaced.
 *
 * This entry provides data shapes and decisions for registration, heartbeat and pairing. It
 * imports `zod` and sibling files, so a
 * browser, a Worker runtime and either engine can import it without importing an engine, an
 * application or a Node API.
 *
 * @module worker-contracts
 */

export type {
  WorkerContractIssue,
  WorkerContractIssueCode,
  WorkerContractParseResult,
} from './worker-contract-parse.ts';
export * from './worker-contract-schemas.ts';

/** Strictly parses a registration request. */
export function parseWorkerRegistrationRequest(
  input: unknown,
): WorkerContractParseResult<WorkerRegistrationRequest> {
  return parseStrict(WorkerRegistrationRequestSchema, input);
}

/** Strictly parses a registration response. */
export function parseWorkerRegistrationResponse(
  input: unknown,
): WorkerContractParseResult<WorkerRegistrationResponse> {
  return parseStrict(WorkerRegistrationResponseSchema, input);
}

/** Strictly parses a heartbeat. */
export function parseWorkerHeartbeat(input: unknown): WorkerContractParseResult<WorkerHeartbeat> {
  return parseStrict(WorkerHeartbeatSchema, input);
}

/** Strictly parses a heartbeat response. */
export function parseWorkerHeartbeatResponse(
  input: unknown,
): WorkerContractParseResult<WorkerHeartbeatResponse> {
  return parseStrict(WorkerHeartbeatResponseSchema, input);
}

/** Strictly parses a control-plane session record. */
export function parseWorkerSessionRecord(
  input: unknown,
): WorkerContractParseResult<WorkerSessionRecord> {
  return parseStrict(WorkerSessionRecordSchema, input);
}

/** Parses registration request JSON text, refusing a repeated key at any depth. */
export function parseWorkerRegistrationRequestText(
  text: string,
): WorkerContractParseResult<WorkerRegistrationRequest> {
  return parseStrictText(WorkerRegistrationRequestSchema, text);
}

/** Parses registration response JSON text, refusing a repeated key at any depth. */
export function parseWorkerRegistrationResponseText(
  text: string,
): WorkerContractParseResult<WorkerRegistrationResponse> {
  return parseStrictText(WorkerRegistrationResponseSchema, text);
}

/** Parses heartbeat JSON text, refusing a repeated key at any depth. */
export function parseWorkerHeartbeatText(text: string): WorkerContractParseResult<WorkerHeartbeat> {
  return parseStrictText(WorkerHeartbeatSchema, text);
}

/** Parses heartbeat response JSON text, refusing a repeated key at any depth. */
export function parseWorkerHeartbeatResponseText(
  text: string,
): WorkerContractParseResult<WorkerHeartbeatResponse> {
  return parseStrictText(WorkerHeartbeatResponseSchema, text);
}

/** Parses session record JSON text, refusing a repeated key at any depth. */
export function parseWorkerSessionRecordText(
  text: string,
): WorkerContractParseResult<WorkerSessionRecord> {
  return parseStrictText(WorkerSessionRecordSchema, text);
}

/**
 * Reports whether the control plane accepted an activity for a Worker. A scheduler asks this, not
 * the Worker's claims: a claimed activity the server did not accept is not routable.
 */
export function isWorkerActivityAccepted(record: WorkerSessionRecord, name: string): boolean {
  return record.accepted.activities.includes(name);
}

/**
 * Reports a positive grant. A capability the Worker declared, one with no decision, or a denied
 * one is not granted: only an explicit `granted` decision from the control plane counts.
 */
export function isWorkerCapabilityGranted(
  grants: readonly WorkerCapabilityGrant[],
  capability: WorkerCapability,
): boolean {
  return grants.some((grant) => grant.capability === capability && grant.decision === 'granted');
}

/** The outcome of applying a heartbeat to a session record. */
export type WorkerHeartbeatApplication =
  | Readonly<{ ok: true; record: WorkerSessionRecord }>
  | Readonly<{ ok: false; code: WorkerHeartbeatRejection }>;

/**
 * Applies a heartbeat to the record it names. The Worker contributes only a sequence and advisory
 * state: `lastSeenAt` comes from the caller's clock, and scope, claims and grants never change.
 *
 * Generation is checked before sequence. A lower generation is stale, a higher one is unknown (the
 * Worker must register first), and a superseded or removed generation is not active. Sequence must
 * strictly increase; gaps are allowed, an equal or lower sequence is a replay.
 */
export function applyWorkerHeartbeat(
  record: WorkerSessionRecord,
  heartbeat: WorkerHeartbeat,
  now: number,
): WorkerHeartbeatApplication {
  if (heartbeat.registrationId !== record.registrationId) {
    return { ok: false, code: 'wrong_registration' };
  }
  if (heartbeat.generation < record.generation) return { ok: false, code: 'stale_generation' };
  if (heartbeat.generation > record.generation) return { ok: false, code: 'unknown_generation' };
  if (record.lifecycle === 'superseded' || record.lifecycle === 'removed') {
    return { ok: false, code: 'not_active' };
  }
  if (heartbeat.sequence <= record.lastSequence) return { ok: false, code: 'stale_sequence' };
  return {
    ok: true,
    record: {
      ...record,
      lastSequence: heartbeat.sequence,
      lastSeenAt: Math.max(record.lastSeenAt, now),
      lastObserved: { state: heartbeat.state, inFlight: heartbeat.inFlight },
    },
  };
}

/** How recently the control plane heard from a Worker. */
export type WorkerFreshness = 'fresh' | 'stale' | 'unavailable';

/**
 * Classifies a record by the server's `lastSeenAt`. Within one freshness window it is `fresh`,
 * within three it is `stale`, and beyond that, or once superseded or removed, it is `unavailable`.
 * A record with no heartbeat yet is measured from its last-seen time, which starts at registration.
 */
export function evaluateWorkerFreshness(record: WorkerSessionRecord, now: number): WorkerFreshness {
  if (record.lifecycle === 'superseded' || record.lifecycle === 'removed') return 'unavailable';
  const age = Math.max(0, now - record.lastSeenAt);
  const window = record.heartbeat.freshnessMilliseconds;
  if (age <= window) return 'fresh';
  return age <= window * 3 ? 'stale' : 'unavailable';
}

/** The generation a control plane assigns to a registration request. */
export type WorkerRegistrationPlan = Readonly<{
  generation: number;
  supersedesGeneration?: number;
  resumed: boolean;
}>;

/**
 * Plans the generation for a registration. A Worker whose `resumeGeneration` equals its live
 * record's generation resumes it, keeping generation and sequence. Any other registration for the
 * installation takes `highWaterGeneration + 1`, supersedes the live record and restarts the
 * sequence. The high-water mark never decreases, so a generation is never reused.
 */
export function planWorkerRegistration(
  input: Readonly<{
    request: Pick<WorkerRegistrationRequest, 'workerId' | 'resumeGeneration'>;
    current?: Pick<WorkerSessionRecord, 'workerId' | 'generation' | 'lifecycle'>;
    highWaterGeneration: number;
  }>,
): WorkerRegistrationPlan {
  const { request, current, highWaterGeneration } = input;
  const live = current && current.lifecycle !== 'superseded' && current.lifecycle !== 'removed';
  if (
    live &&
    current.workerId === request.workerId &&
    request.resumeGeneration === current.generation
  ) {
    return { generation: current.generation, resumed: true };
  }
  const generation = Math.max(highWaterGeneration, current?.generation ?? 0) + 1;
  return live
    ? { generation, supersedesGeneration: current.generation, resumed: false }
    : { generation, resumed: false };
}

/** Marks a record as replaced by a newer generation. Its heartbeats are then refused as `not_active`. */
export function supersedeWorkerSession(record: WorkerSessionRecord): WorkerSessionRecord {
  return { ...record, lifecycle: 'superseded' };
}

export * from './worker-pairing.ts';
