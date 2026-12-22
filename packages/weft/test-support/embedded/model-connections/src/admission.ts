import type {
  BillingSelection,
  ExecutionEnvironment,
  ProviderCapability,
  ProviderRestriction,
  WorkloadKind,
} from './capability.ts';
import type { ConnectionAuth, ConnectionBilling, ModelConnection } from './descriptor.ts';
import { classifyProviderFailure, type ProviderFailureCode } from './provider-failure.ts';
import {
  createModelConnectionResolver,
  judge,
  type ConnectionAuthority,
  type CredentialReader,
  type ModelConnectionHandle,
  type RefusalReason,
  type ResolutionRequest,
} from './resolver.ts';

/**
 * What a caller asks admission for. Every field after `deployment` is a claim: the host confirms
 * each against its own records, and the connection's mode and billing come from the canonical
 * descriptor, never from here.
 */
export interface AdmissionRequest extends ResolutionRequest {
  readonly workload: WorkloadKind;
  /** The environment the caller says it runs in. The host's confirmed environment must equal it. */
  readonly environment: ExecutionEnvironment;
  readonly mode: ConnectionAuth;
  readonly billing: ConnectionBilling;
  /** The explicit selection this call relies on. */
  readonly selectionId: string;
}

/** The host's current view of one connection's eligibility for one request. */
export interface AdmissionSnapshot {
  /** What the connection's provider supports, or `null` when the host has no declaration. */
  readonly capability: ProviderCapability | null;
  /** The environment the host itself confirms for this deployment. */
  readonly environment: ExecutionEnvironment;
  /** The grants the principal holds on the installation now. */
  readonly grants: readonly string[];
  readonly principalRestriction: ProviderRestriction;
  readonly installationRestriction: ProviderRestriction;
  /** The principal's current explicit selection for this connection, or `null` for none. */
  readonly selection: BillingSelection | null;
  /** The account the connection is currently bound to. */
  readonly accountId: string;
  /** Whether a person is present for this call, as the host confirms it. */
  readonly workload: WorkloadKind;
  /**
   * The host's own ordering counter now: the generation of the newest selection it has recorded.
   * A selection's `generation` is assigned by the host when the person makes it.
   */
  readonly generation: number;
  /**
   * The highest selection generation the host has invalidated in this principal and workspace
   * scope because of a dispatch failure; `0` when none. Admission reads it on every lookup and
   * keeps no copy: a selection at or below it is refused before any credential read.
   */
  readonly blockedThroughGeneration: number;
}

/** What admission reports to the host when a dispatched call fails. */
export interface DispatchFailureReport {
  /** The scope the failure invalidates selections in. */
  readonly principal: string;
  readonly workspace: string;
  readonly selectionId: string;
  /** Provenance: the generation of the selection the failed call ran under. */
  readonly selectionGeneration: number;
  /**
   * Provenance: the host's own `generation` in the snapshot that admitted the call. It is not
   * the bound: the call may have run while the host recorded newer selections.
   */
  readonly observedGeneration: number;
  readonly code: ProviderFailureCode;
}

/**
 * The host's durable failure record. Admission never keeps one. On `recordFailure` the host
 * raises `blockedThroughGeneration` for the report's principal and workspace scope to the host's
 * own current generation at the moment it records the failure, which spends every selection that
 * existed when the call failed, including one made while the call was running. A selection the
 * host numbers after that moment is admitted again.
 */
export interface FailureRecorder {
  recordFailure(report: DispatchFailureReport): Promise<void>;
}

/** Read-only host policy. Returns `null` when the host holds nothing for the connection. */
export interface AdmissionAuthority {
  lookup(request: AdmissionRequest, connectionId: string): Promise<AdmissionSnapshot | null>;
}

export type AdmissionReason =
  | RefusalReason
  | 'missing-evidence'
  | 'missing-selection'
  | 'selection-mismatch'
  | 'selection-blocked'
  | 'claim-mismatch'
  | 'account-changed'
  | 'environment-mismatch'
  | 'workload-mismatch'
  | 'invalid-scope'
  | 'missing-grant'
  | 'restriction-widened'
  | 'deployment-not-supported'
  | 'workload-not-allowed'
  | 'billing-not-supported'
  | 'mode-not-supported'
  | 'restricted-by-principal'
  | 'restricted-by-installation';

/**
 * The auditable result of one admission. It names the connection and takes its mode and billing
 * from the canonical descriptor (`null` while the connection is unknown). It never carries a
 * credential or a provider's message.
 */
export interface AdmissionRecord {
  readonly outcome: 'admitted' | 'denied' | 'failed';
  readonly reason: AdmissionReason | 'admitted' | 'provider-failure';
  readonly connectionId: string;
  readonly mode: ConnectionAuth | null;
  readonly billing: ConnectionBilling | null;
  readonly workload: WorkloadKind;
  readonly environment: ExecutionEnvironment;
  readonly selectionId: string;
  readonly failure?: ProviderFailureCode;
}

export type AdmissionResult =
  | { readonly ok: true; readonly handle: ModelConnectionHandle; readonly record: AdmissionRecord }
  | { readonly ok: false; readonly record: AdmissionRecord };

export type DispatchResult<Value> =
  | { readonly ok: true; readonly value: Value; readonly record: AdmissionRecord }
  | { readonly ok: false; readonly record: AdmissionRecord };

export interface ProviderAdmission {
  /** Judge eligibility, read the credential and judge again. Never retries and never falls back. */
  admit(connection: ModelConnection, request: AdmissionRequest): Promise<AdmissionResult>;
  /**
   * Admit, run one call with the handle, and map a failure to a stable code. Any failure,
   * including an uncertain completion, is reported to the host's `FailureRecorder` before it is
   * returned; the host then refuses every selection that existed, so a retry or a replacement
   * needs a new explicit selection. Admission itself retains nothing and tries no other
   * connection. A recorder that throws changes nothing about the returned failure.
   */
  dispatch<Value>(
    connection: ModelConnection,
    request: AdmissionRequest,
    run: (handle: ModelConnectionHandle) => Promise<Value>,
  ): Promise<DispatchResult<Value>>;
}

export interface ProviderAdmissionOptions {
  readonly authority: ConnectionAuthority;
  readonly admission: AdmissionAuthority;
  readonly failures: FailureRecorder;
  readonly readCredential: CredentialReader;
}

function wellFormedGrants(grants: readonly string[]): boolean {
  return grants.every(
    (grant) => typeof grant === 'string' && grant.length > 0 && !grant.includes('*'),
  );
}

/** A value of a restriction that the provider's own declaration does not offer. */
function widens(restriction: ProviderRestriction, capability: ProviderCapability): boolean {
  const outside = <Value>(
    asked: readonly Value[] | undefined,
    offered: readonly Value[],
  ): boolean => asked !== undefined && asked.some((value) => !offered.includes(value));
  return (
    outside(restriction.deployments, capability.deployments) ||
    outside(restriction.workloads, capability.workloads) ||
    outside(restriction.billing, capability.billing) ||
    outside(restriction.modes, capability.modes)
  );
}

type Dimension = 'deployments' | 'workloads' | 'billing' | 'modes';

function permitted(
  dimension: Dimension,
  value: string,
  capability: ProviderCapability,
  snapshot: AdmissionSnapshot,
  unsupported: AdmissionReason,
): AdmissionReason | null {
  if (!(capability[dimension] as readonly string[]).includes(value)) return unsupported;
  const principal = snapshot.principalRestriction[dimension] as readonly string[] | undefined;
  if (principal !== undefined && !principal.includes(value)) return 'restricted-by-principal';
  const installation = snapshot.installationRestriction[dimension] as readonly string[] | undefined;
  if (installation !== undefined && !installation.includes(value)) {
    return 'restricted-by-installation';
  }
  return null;
}

/**
 * Judge one request against the canonical descriptor and the host's snapshot. Returns the first
 * reason to deny, or `null`. It reads no credential and takes no claim at its word.
 */
function evaluate(
  canonical: ModelConnection,
  request: AdmissionRequest,
  snapshot: AdmissionSnapshot,
): AdmissionReason | null {
  const capability = snapshot.capability;
  if (capability === null || capability.provenance.length === 0) return 'missing-evidence';
  if (request.mode !== canonical.auth || request.billing !== canonical.billing) {
    return 'claim-mismatch';
  }
  const selection = snapshot.selection;
  if (selection === null) return 'missing-selection';
  if (
    selection.selectionId !== request.selectionId ||
    selection.connectionId !== canonical.id ||
    selection.mode !== canonical.auth ||
    selection.billing !== canonical.billing
  ) {
    return 'selection-mismatch';
  }
  // A selection numbered after the host's own generation contradicts the host.
  if (selection.generation > snapshot.generation) return 'selection-mismatch';
  // The host's own failure record, read in this snapshot: nothing is remembered here.
  if (selection.generation <= snapshot.blockedThroughGeneration) return 'selection-blocked';
  if (selection.accountId !== snapshot.accountId) return 'account-changed';
  if (request.environment !== snapshot.environment) return 'environment-mismatch';
  if (request.workload !== snapshot.workload) return 'workload-mismatch';
  if (!wellFormedGrants(snapshot.grants)) return 'invalid-scope';
  if (!capability.grants.every((grant) => snapshot.grants.includes(grant))) return 'missing-grant';
  if (
    widens(snapshot.principalRestriction, capability) ||
    widens(snapshot.installationRestriction, capability)
  ) {
    return 'restriction-widened';
  }
  return (
    permitted(
      'deployments',
      snapshot.environment,
      capability,
      snapshot,
      'deployment-not-supported',
    ) ??
    permitted('workloads', snapshot.workload, capability, snapshot, 'workload-not-allowed') ??
    permitted('billing', canonical.billing, capability, snapshot, 'billing-not-supported') ??
    permitted('modes', canonical.auth, capability, snapshot, 'mode-not-supported')
  );
}

/** The host-confirmed values an admission record reports instead of the caller's claims. */
interface Confirmed {
  readonly workload: WorkloadKind;
  readonly environment: ExecutionEnvironment;
}

interface ObservedGenerations {
  readonly selectionGeneration: number;
  readonly hostGeneration: number;
}

type Verdict =
  | {
      readonly allowed: true;
      readonly canonical: ModelConnection;
      readonly confirmed: Confirmed;
      /** The generations the host reported in the snapshot that allowed the call. */
      readonly observed: ObservedGenerations;
    }
  | {
      readonly allowed: false;
      readonly reason: AdmissionReason;
      readonly canonical: ModelConnection | undefined;
      readonly confirmed: Confirmed | undefined;
    };

/**
 * Compose the connection resolver with eligibility and explicit billing selection. Eligibility
 * is judged before the credential reader runs, again immediately before it runs, and a last time
 * after the resolver returns; the last judgement follows no await before the handle is returned.
 */
export function createProviderAdmission(options: ProviderAdmissionOptions): ProviderAdmission {
  const { authority, admission, failures, readCredential } = options;

  async function verdict(supplied: ModelConnection, request: AdmissionRequest): Promise<Verdict> {
    let lookups: [
      Awaited<ReturnType<ConnectionAuthority['lookup']>>,
      Awaited<ReturnType<AdmissionAuthority['lookup']>>,
    ];
    try {
      lookups = await Promise.all([
        authority.lookup(request, supplied.id),
        admission.lookup(request, supplied.id),
      ]);
    } catch {
      return {
        allowed: false,
        reason: 'authority-unavailable',
        canonical: undefined,
        confirmed: undefined,
      };
    }
    const [connectionSnapshot, snapshot] = lookups;
    const judged = judge(supplied, request, connectionSnapshot);
    if ('refusal' in judged) {
      return { allowed: false, reason: judged.refusal, canonical: undefined, confirmed: undefined };
    }
    const canonical = judged.canonical;
    if (snapshot === null) {
      return { allowed: false, reason: 'missing-evidence', canonical, confirmed: undefined };
    }
    const reason = evaluate(canonical, request, snapshot);
    const confirmed = { workload: snapshot.workload, environment: snapshot.environment };
    return reason === null
      ? {
          allowed: true,
          canonical,
          confirmed,
          observed: {
            selectionGeneration: snapshot.selection?.generation ?? 0,
            hostGeneration: snapshot.generation,
          },
        }
      : { allowed: false, reason, canonical, confirmed };
  }

  function record(
    request: AdmissionRequest,
    canonical: ModelConnection | undefined,
    outcome: AdmissionRecord['outcome'],
    reason: AdmissionRecord['reason'],
    connectionId: string,
    confirmed: Confirmed | undefined,
  ): AdmissionRecord {
    return {
      outcome,
      reason,
      connectionId,
      mode: canonical?.auth ?? null,
      billing: canonical?.billing ?? null,
      workload: confirmed?.workload ?? request.workload,
      environment: confirmed?.environment ?? request.environment,
      selectionId: request.selectionId,
    };
  }

  /** Admit a call on inputs the caller can no longer change. */
  async function admitSnapshot(
    supplied: ModelConnection,
    request: AdmissionRequest,
  ): Promise<{ result: AdmissionResult; observed?: ObservedGenerations }> {
    const deny = (
      reason: AdmissionReason,
      canonical?: ModelConnection,
      confirmed?: Confirmed,
    ): { result: AdmissionResult } => ({
      result: {
        ok: false,
        record: record(request, canonical, 'denied', reason, supplied.id, confirmed),
      },
    });

    const first = await verdict(supplied, request);
    if (!first.allowed) return deny(first.reason, first.canonical, first.confirmed);

    let lateDenial: Extract<Verdict, { allowed: false }> | undefined;
    const resolver = createModelConnectionResolver({
      authority,
      readCredential: async (reference) => {
        const gate = await verdict(supplied, request);
        if (!gate.allowed) {
          lateDenial = gate;
          throw new Error('denied');
        }
        return readCredential(reference);
      },
    });
    const resolved = await resolver.resolve(supplied, request);
    if (lateDenial !== undefined) {
      return deny(lateDenial.reason, lateDenial.canonical, lateDenial.confirmed);
    }
    if (!resolved.ok) return deny(resolved.reason, first.canonical, first.confirmed);

    const last = await verdict(supplied, request);
    if (!last.allowed) return deny(last.reason, last.canonical, last.confirmed);
    return {
      result: {
        ok: true,
        handle: resolved.handle,
        record: record(
          request,
          last.canonical,
          'admitted',
          'admitted',
          supplied.id,
          last.confirmed,
        ),
      },
      observed: last.observed,
    };
  }

  return {
    // Snapshot both inputs before the first await: the caller may mutate them mid-lookup.
    async admit(connectionInput, requestInput) {
      const supplied: ModelConnection = Object.freeze({ ...connectionInput });
      const request: AdmissionRequest = Object.freeze({ ...requestInput });
      const { result } = await admitSnapshot(supplied, request);
      return result;
    },
    async dispatch(connectionInput, requestInput, run) {
      const supplied: ModelConnection = Object.freeze({ ...connectionInput });
      const request: AdmissionRequest = Object.freeze({ ...requestInput });
      const { result, observed } = await admitSnapshot(supplied, request);
      if (!result.ok || observed === undefined) return { ok: false, record: result.record };
      try {
        return { ok: true, value: await run(result.handle), record: result.record };
      } catch (error) {
        const failure = classifyProviderFailure(error);
        // The host owns the failure record. A host that cannot record it has still failed
        // closed: the call failed, and nothing is kept here for a later admission to inherit.
        try {
          await failures.recordFailure({
            principal: request.principal,
            workspace: request.workspace,
            selectionId: request.selectionId,
            selectionGeneration: observed.selectionGeneration,
            observedGeneration: observed.hostGeneration,
            code: failure,
          });
        } catch {
          // Reported to nobody: a thrown message can carry a credential.
        }
        return {
          ok: false,
          record: { ...result.record, outcome: 'failed', reason: 'provider-failure', failure },
        };
      }
    },
  };
}
