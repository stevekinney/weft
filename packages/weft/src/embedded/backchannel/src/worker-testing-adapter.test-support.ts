/**
 * A small in-memory Worker host and control plane that passes the conformance kit, built only from
 * the public `worker-contracts` and `worker-testing` entries, and the deliberate breaks of it. The
 * clean-consumer test runs this file against the packed package.
 */

import {
  applyWorkerHeartbeat,
  applyWorkerPairing,
  authorizeWorkerPairing,
  dispatchWorkerActivity,
  observeWorkerPairing,
  parseWorkerHeartbeat,
  parseWorkerRegistrationRequest,
  planWorkerRegistration,
  selectWorkerCandidate,
  supersedeWorkerSession,
  type WorkerActivityRequest,
  type WorkerEligibilitySnapshot,
  type WorkerHeartbeatRejection,
  type WorkerHeartbeatResponse,
  type WorkerPairingCommand,
  type WorkerPairingRecord,
  type WorkerPairingStore,
  type WorkerRegistrationResponse,
  type WorkerSessionRecord,
} from './worker-contracts.ts';
import type { WorkerConformanceEnvironment, WorkerConformanceSubject } from './worker-testing.ts';

/** One way the adapter can be wrong. Each changes one decision of the conforming adapter. */
export type Defect =
  | 'reissues-claim'
  | 'restarts-active-pairing'
  | 'refused-claim-revokes'
  | 'unfenced-start'
  | 'unfenced-claim'
  | 'status-for-any-machine'
  | 'claim-by-any-machine'
  | 'registration-by-any-machine'
  | 'keeps-generation-on-replacement'
  | 'accepts-replaced-heartbeat'
  | 'ignores-heartbeat-generation'
  | 'accepts-old-generation'
  | 'accepts-replayed-heartbeat'
  | 'accepts-lower-sequence'
  | 'never-starts'
  | 'replay-renews-freshness'
  | 'ignores-freshness'
  | 'resumes-without-echo'
  | 'never-resumes'
  | 'resume-resets-sequence'
  | 'resumes-any-worker'
  | 'resumes-any-generation'
  | 'status-lags-claim'
  | 'disconnect-revokes'
  | 'executes-after-revocation'
  | 'revocation-misses-later-dispatches'
  | 'registers-after-revocation'
  | 'refused-registration-takes-generation'
  | 'heartbeats-after-revocation'
  | 'status-ignores-revocation'
  | 'frozen-running-authority'
  | 'running-authority-always-refused'
  | 'trusts-claimed-installation'
  | 'trusts-any-heartbeat-caller'
  | 'foreign-heartbeat-takes-effect'
  | 'any-owner-revokes'
  | 'refused-revoke-takes-effect'
  | 'ignores-request-principal'
  | 'ignores-request-scope'
  | 'starts-refused-dispatch'
  | 'never-asks-admit'
  | 'ignores-admission-refusal'
  | 'accepts-malformed-pairing'
  | 'accepts-secret-shaped-input'
  | 'rethrows-engine-error'
  | 'traces-engine-error'
  | 'keeps-rejected-input'
  | 'summarizes-proof'
  | 'summarizes-credential-handle'
  | 'empty-summaries'
  | 'reports-no-errors'
  | 'keeps-no-traces'
  | 'traces-proof'
  | 'echoes-proof'
  | 'rejects-with-proof'
  | 'status-includes-credential'
  | 'registration-response-extra-field'
  | 'heartbeat-response-extra-field';

type Stored = { revision: number; record: WorkerPairingRecord };

/** Builds one subject. With no defect it conforms. */
export function createMemorySubject(
  environment: WorkerConformanceEnvironment,
  defect?: Defect,
): WorkerConformanceSubject {
  const pairings = new Map<string, Stored>();
  const sessions = new Map<string, WorkerSessionRecord>();
  const live = new Map<string, string>();
  const highWater = new Map<string, number>();
  const errors: unknown[] = [];
  const traces: unknown[] = [];
  const proofs: string[] = [];
  const staleStatus = new Map<string, unknown>();
  let registrations = 0;
  let refusedAfterAdmission = false;
  const is = (name: Defect) => defect === name;

  const installationOf = (installationId: string) =>
    environment.installations.find((entry) => entry.installationId === installationId);

  const refuse = (reason: string) => {
    if (!is('reports-no-errors')) errors.push(reason);
  };

  function store(commandKind: string): WorkerPairingStore {
    return {
      load: async ({ installationId }) => {
        const found = pairings.get(installationId);
        return found && { revision: String(found.revision), record: found.record };
      },
      commit: async ({ installationId }, expected, record) => {
        const unfenced = is(commandKind === 'start' ? 'unfenced-start' : 'unfenced-claim');
        await environment.beforePairingCommit();
        // Read after the wait, so a fenced commit sees what the other command wrote.
        const found = pairings.get(installationId);
        if (!unfenced && (found && String(found.revision)) !== expected) return false;
        pairings.set(installationId, { revision: (found?.revision ?? 0) + 1, record });
        return true;
      },
    };
  }

  function revokeRecord(installationId: string) {
    const found = pairings.get(installationId);
    if (!found) return;
    const { record } = found;
    pairings.set(installationId, {
      revision: found.revision + 1,
      record: { ...record, state: 'revoked' },
    });
  }

  const paired = (installationId: string) =>
    pairings.get(installationId)?.record.state === 'active';

  const liveRecord = (installationId: string) => sessions.get(live.get(installationId) ?? '');

  const pair: WorkerConformanceSubject['pair'] = async (command, caller) => {
    proofs.push(caller.proof);
    if (is('rejects-with-proof')) throw new Error(`cannot pair with ${caller.proof}`);
    let { authority } = caller;
    // Drops the field the contract would refuse, as a lenient parser does.
    const { code: _code, ...lenient } = command as WorkerPairingCommand & { code?: unknown };
    const input: unknown = is('accepts-malformed-pairing') ? lenient : command;
    const current = pairings.get(command.installationId)?.record;
    if (current?.state === 'active') {
      if (is('reissues-claim') && command.kind === 'claim') return statusAnswer(current);
      if (is('restarts-active-pairing') && command.kind === 'start') return statusAnswer(current);
      if (is('refused-claim-revokes') && command.kind === 'claim')
        revokeRecord(command.installationId);
    }
    if (is('claim-by-any-machine') && command.kind === 'claim' && current) {
      authority = { ...authority, kind: 'machine', keyId: current.keyId };
    }
    if (is('any-owner-revokes') && command.kind === 'revoke' && current) {
      authority = {
        ...authority,
        scopeId: current.scopeId,
        installationId: current.installationId,
        ownerId: current.ownerId,
      };
    }
    const result = await applyWorkerPairing(
      store(command.kind),
      input,
      authority,
      environment.now(),
    );
    if (!result.ok) {
      refuse(`pairing ${command.kind} refused: ${result.code}`);
      if (is('keeps-rejected-input')) errors.push(command);
      if (is('refused-revoke-takes-effect') && command.kind === 'revoke') {
        revokeRecord(command.installationId);
      }
      return result;
    }
    if (is('status-lags-claim') && command.kind === 'claim') {
      staleStatus.set(command.installationId, {
        ...result.status,
        state: 'confirmed',
        expiresAt: 1,
      });
    }
    if (is('status-ignores-revocation') && command.kind === 'revoke') {
      staleStatus.set(command.installationId, { ...result.status, state: 'active' });
    }
    if (is('status-includes-credential')) {
      return { ...result, status: { ...result.status, keyId: 'key' } };
    }
    return result;
  };

  function statusAnswer(record: WorkerPairingRecord) {
    const { keyId: _keyId, ownerId: _ownerId, ...status } = record;
    return { ok: true as const, status };
  }

  const observePairing: WorkerConformanceSubject['observePairing'] = async (caller) => {
    const { installationId } = caller.authority;
    const record = pairings.get(installationId)?.record;
    if (!record) return undefined;
    const stale = staleStatus.get(installationId);
    if (stale) return stale as ReturnType<typeof observeWorkerPairing>;
    const { scopeId, origin } = caller.authority;
    const authority = is('status-for-any-machine')
      ? { scopeId, installationId, origin, kind: 'owner' as const, ownerId: record.ownerId }
      : caller.authority;
    return observeWorkerPairing(record, authority);
  };

  function rejected(
    code: Extract<WorkerRegistrationResponse, { outcome: 'rejected' }>['code'],
    installationId: string,
  ): WorkerRegistrationResponse {
    refuse(`registration refused: ${code}`);
    if (is('refused-registration-takes-generation')) {
      highWater.set(installationId, (highWater.get(installationId) ?? 0) + 1);
    }
    return { version: 1, kind: 'worker-registration-response', outcome: 'rejected', code };
  }

  const register: WorkerConformanceSubject['register'] = async (request, caller) => {
    proofs.push(caller.proof);
    const parsed = parseWorkerRegistrationRequest(request);
    if (!parsed.ok && !is('accepts-secret-shaped-input')) {
      if (is('keeps-rejected-input')) errors.push(request);
      return rejected('invalid_registration', caller.authority.installationId);
    }
    const value = parsed.ok
      ? parsed.value
      : { ...request, deployment: { name: 'x', buildId: 'y' } };
    const { authority } = caller;
    const installationId = is('trusts-claimed-installation')
      ? value.installationId
      : authority.installationId;
    const record = pairings.get(installationId)?.record;
    const installation = installationOf(installationId);
    let actor = authority;
    if (record && actor.kind === 'machine') {
      if (is('registration-by-any-machine')) actor = { ...actor, keyId: record.keyId };
      if (is('trusts-claimed-installation')) {
        const { scopeId, ownerId, keyId } = record;
        actor = { ...actor, scopeId, installationId, ownerId, keyId };
      }
    }
    const permitted =
      record !== undefined &&
      installation?.bindingId === value.bindingId &&
      value.installationId === installationId &&
      (authorizeWorkerPairing(record, actor, record.generation) ||
        (is('registers-after-revocation') && record.state === 'revoked'));
    if (!permitted) return rejected('binding_not_permitted', installationId);
    return accept(value, installationId, installation.scopeId);
  };

  function accept(
    value: Parameters<WorkerConformanceSubject['register']>[0],
    installationId: string,
    scope: string,
  ): WorkerRegistrationResponse {
    const current = liveRecord(installationId);
    let resume = value.resumeGeneration;
    let { workerId } = value;
    if (current) {
      if (is('resumes-without-echo')) resume = current.generation;
      if (is('never-resumes')) resume = undefined;
      if (is('resumes-any-worker')) workerId = current.workerId;
      if (is('resumes-any-generation') && resume !== undefined) resume = current.generation;
      if (is('keeps-generation-on-replacement')) {
        workerId = current.workerId;
        resume = current.generation;
      }
    }
    const plan = planWorkerRegistration({
      request: { workerId, ...(resume === undefined ? {} : { resumeGeneration: resume }) },
      ...(current ? { current } : {}),
      highWaterGeneration: highWater.get(installationId) ?? 0,
    });
    const now = environment.now();
    const resumed = plan.resumed && current !== undefined;
    if (current && !resumed && !is('accepts-replaced-heartbeat')) {
      sessions.set(current.registrationId, supersedeWorkerSession(current));
    }
    const { version: _version, kind: _kind, installationId: _installation, ...claims } = value;
    const { bindingId, workerId: _worker, resumeGeneration: _resume, ...claimed } = claims;
    registrations += 1;
    const record: WorkerSessionRecord = {
      version: 1,
      kind: 'worker-session-record',
      scope,
      installationId,
      bindingId,
      registrationId: resumed ? current.registrationId : `registration-${registrations}`,
      workerId: value.workerId,
      generation: plan.generation,
      lifecycle: 'active',
      registeredAt: now,
      lastSeenAt: now,
      lastSequence: resumed && !is('resume-resets-sequence') ? current.lastSequence : 0,
      heartbeat: environment.heartbeatPolicy,
      grants: [],
      accepted: { activities: claimed.activities, concurrency: 4, verifiedConnections: [] },
      claims: claimed,
    };
    sessions.set(record.registrationId, record);
    live.set(installationId, record.registrationId);
    highWater.set(installationId, plan.generation);
    return {
      version: 1,
      kind: 'worker-registration-response',
      outcome: 'accepted',
      registrationId: record.registrationId,
      scope,
      generation: plan.generation,
      ...(plan.supersedesGeneration === undefined
        ? {}
        : { supersedesGeneration: plan.supersedesGeneration }),
      acceptedActivities: record.accepted.activities,
      concurrency: record.accepted.concurrency,
      verifiedConnections: [],
      capabilityGrants: [],
      heartbeat: record.heartbeat,
      registeredAt: now,
      ...(is('echoes-proof') ? { proof: proofs.at(-1) } : {}),
      ...(is('registration-response-extra-field') ? { keyId: 'key' } : {}),
    };
  }

  function beatRefused(code: WorkerHeartbeatRejection): WorkerHeartbeatResponse {
    refuse(`heartbeat refused: ${code}`);
    return { version: 1, kind: 'worker-heartbeat-response', outcome: 'rejected', code };
  }

  const heartbeat: WorkerConformanceSubject['heartbeat'] = async (report, caller) => {
    proofs.push(caller.proof);
    const parsed = parseWorkerHeartbeat(report);
    if (!parsed.ok) return beatRefused('not_active');
    const record = sessions.get(parsed.value.registrationId);
    if (!record) return beatRefused('wrong_registration');
    const pairing = pairings.get(record.installationId)?.record;
    const own = caller.authority.installationId === record.installationId;
    if (!own && !is('trusts-any-heartbeat-caller')) {
      if (is('foreign-heartbeat-takes-effect')) {
        sessions.set(record.registrationId, { ...record, lastSequence: parsed.value.sequence });
      }
      return beatRefused('wrong_registration');
    }
    if (!pairing) return beatRefused('not_active');
    if (!paired(record.installationId) && !is('heartbeats-after-revocation')) {
      return beatRefused('not_active');
    }
    let beat = parsed.value;
    if (is('ignores-heartbeat-generation') && beat.generation < record.generation) {
      beat = { ...beat, generation: record.generation };
    }
    const onlyRefusesEqual = is('accepts-lower-sequence') && beat.sequence !== record.lastSequence;
    const previous =
      is('accepts-replayed-heartbeat') || onlyRefusesEqual
        ? { ...record, lastSequence: 0 }
        : record;
    const applied = applyWorkerHeartbeat(previous, beat, environment.now());
    if (!applied.ok) {
      if (is('replay-renews-freshness') && applied.code === 'stale_sequence') {
        sessions.set(record.registrationId, { ...record, lastSeenAt: environment.now() });
      }
      return beatRefused(applied.code);
    }
    sessions.set(record.registrationId, applied.record);
    return {
      version: 1,
      kind: 'worker-heartbeat-response',
      outcome: 'accepted',
      sequence: beat.sequence,
      lastSeenAt: applied.record.lastSeenAt,
      ...(is('heartbeat-response-extra-field') ? { keyId: 'key' } : {}),
    };
  };

  const disconnect: WorkerConformanceSubject['disconnect'] = async (caller) => {
    if (is('disconnect-revokes')) revokeRecord(caller.authority.installationId);
  };

  function snapshot(request: WorkerActivityRequest): WorkerEligibilitySnapshot {
    const installation = installationOf(request.installationId);
    const record = liveRecord(request.installationId);
    const revoked =
      !paired(request.installationId) &&
      !(is('revocation-misses-later-dispatches') && refusedAfterAdmission);
    const now = environment.now();
    return {
      grant: {
        principal: installation?.ownerId ?? '',
        scope: installation?.scopeId ?? '',
        revoked,
        activities: ['sendEmail'],
        capabilities: [],
        connections: [],
        billingIntents: [],
      },
      connections: [],
      candidates: record
        ? [
            {
              record: is('ignores-freshness') ? { ...record, lastSeenAt: now } : record,
              localPermission: 'enabled',
              inFlight: 0,
            },
          ]
        : [],
      now,
    };
  }

  const dispatch: WorkerConformanceSubject['dispatch'] = async (input, attempt) => {
    let request = input;
    const installation = installationOf(request.installationId);
    if (installation && is('ignores-request-principal')) {
      request = { ...request, principal: installation.ownerId };
    }
    if (installation && is('ignores-request-scope')) {
      request = { ...request, scope: installation.scopeId };
    }
    if (is('accepts-old-generation')) {
      const generation = liveRecord(request.installationId)?.generation;
      request = { ...request, expectedGeneration: generation ?? request.expectedGeneration };
    }
    if (!is('keeps-no-traces')) traces.push(`dispatch ${request.operationId}`);
    const adapter = environment.adapterFor(request.installationId);
    const { signal } = new AbortController();
    const selection = selectWorkerCandidate(request, snapshot(request));
    if (!selection.ok) {
      const { outcome, reason } = selection;
      refuse(`dispatch refused: ${reason}`);
      if (is('starts-refused-dispatch')) {
        await adapter.start(request, attempt, {
          signal,
          currentAuthority: () => ({ ok: false, outcome, reason }),
        });
      }
      return { dispatched: false, outcome, reason };
    }
    const early = snapshot(request);
    let reads = 0;
    // The break answers the pre-start check from before the engine was asked.
    const read = () => {
      reads += 1;
      return is('executes-after-revocation') && reads === 1 ? early : snapshot(request);
    };
    if (is('never-starts')) return { dispatched: true };
    if (!is('never-asks-admit')) {
      const admission = await adapter.admit(request, {
        signal,
        currentAuthority: () => ({ ok: true }),
      });
      if (!admission.admitted && !is('ignores-admission-refusal')) {
        return { dispatched: false, outcome: admission.outcome, reason: admission.reason };
      }
    }
    try {
      const result = await dispatchWorkerActivity({
        adapter: {
          ...adapter,
          start: (startRequest, startAttempt, context) => {
            const held = context.currentAuthority();
            return adapter.start(startRequest, startAttempt, {
              signal: context.signal,
              currentAuthority: () => {
                if (is('frozen-running-authority')) return held;
                if (is('running-authority-always-refused')) {
                  return { ok: false, outcome: 'revoked', reason: 'grant_revoked' };
                }
                return context.currentAuthority();
              },
            });
          },
        },
        request,
        attempt,
        selected: selection.selected,
        readSnapshot: read,
        signal,
      });
      refusedAfterAdmission ||= !result.dispatched;
      return result;
    } catch (error) {
      if (is('rethrows-engine-error')) throw error;
      traces.push(
        is('traces-engine-error')
          ? error
          : `failed ${is('keeps-no-traces') ? '' : request.operationId}`,
      );
      refuse('the engine reported a failed attempt');
      return { dispatched: true };
    }
  };

  const publicRecord: WorkerConformanceSubject['publicRecord'] = async () => ({
    summaries: is('empty-summaries')
      ? []
      : [...pairings].map(([installationId, { record }]) => ({
          installationId,
          state: record.state,
          ...(is('summarizes-proof') ? { proof: proofs.at(-1) } : {}),
          ...(is('summarizes-credential-handle') ? { keyId: record.keyId } : {}),
        })),
    errors,
    traces: is('traces-proof') ? [...traces, ...proofs] : traces,
  });

  return {
    pair,
    observePairing,
    register,
    heartbeat,
    disconnect,
    dispatch,
    publicRecord,
    dispose: async () => undefined,
  };
}
