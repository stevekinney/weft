import {
  modelConnectionFields,
  type ConnectionAuth,
  type ConnectionBilling,
  type ConnectionPurpose,
  type ConnectionRuntime,
  type ModelConnection,
} from './descriptor.ts';

/** What the host is asked to resolve: who, where, doing what, from which deployment. */
export interface ResolutionRequest {
  readonly principal: string;
  readonly workspace: string;
  readonly operation: string;
  readonly deployment: string;
}

/** The host's current view of one connection for one request. */
export interface AuthoritySnapshot {
  /** Whether the principal is a current member of the request's workspace. */
  readonly memberOfWorkspace: boolean;
  /** The organizations the host has explicitly granted the principal. */
  readonly grantedOrganizations: readonly string[];
  /**
   * The canonical stored descriptor for the connection ID: every field, including its current
   * revision. The resolver compares the caller's descriptor with it and takes every judgement,
   * credential reference and handle field from it, never from the caller.
   */
  readonly connection: ModelConnection;
}

/** Read-only host authority. Returns `null` for an unknown connection. A cached answer is the host's choice. */
export interface ConnectionAuthority {
  lookup(request: ResolutionRequest, connectionId: string): Promise<AuthoritySnapshot | null>;
}

/** Reads a credential by opaque reference. Called only after authority has passed. */
export type CredentialReader = (reference: string) => Promise<string | null>;

export type RefusalReason =
  | 'unknown-connection'
  | 'connection-mismatch'
  | 'foreign-workspace'
  | 'not-a-member'
  | 'audience-mismatch'
  | 'stale-revision'
  | 'not-granted'
  | 'authority-unavailable'
  | 'missing-reference'
  | 'credential-unavailable';

/** A usable connection. The credential is reachable only through `reveal`, and never serializes. */
export interface ModelConnectionHandle {
  readonly connectionId: string;
  readonly runtime: ConnectionRuntime;
  /** The mode of authentication the provider will see. */
  readonly mode: ConnectionAuth;
  readonly billing: ConnectionBilling;
  readonly purpose: ConnectionPurpose;
  reveal(): string | undefined;
}

export type ResolutionResult =
  | { readonly ok: true; readonly handle: ModelConnectionHandle }
  | { readonly ok: false; readonly reason: RefusalReason };

export interface ModelConnectionResolver {
  resolve(connection: ModelConnection, request: ResolutionRequest): Promise<ResolutionResult>;
}

export interface ModelConnectionResolverOptions {
  readonly authority: ConnectionAuthority;
  readonly readCredential: CredentialReader;
}

function refuse(reason: RefusalReason): ResolutionResult {
  return { ok: false, reason };
}

function ownerIsGranted(
  connection: ModelConnection,
  request: ResolutionRequest,
  snapshot: AuthoritySnapshot,
): boolean {
  switch (connection.owner) {
    case 'user':
      return connection.ownerId === request.principal;
    case 'organization':
      return snapshot.grantedOrganizations.includes(connection.ownerId);
    case 'installation':
      return connection.ownerId === request.workspace;
  }
}

/**
 * Decide from a current snapshot. The supplied descriptor is only a claim: it must equal the
 * canonical one in every field, and on success the canonical descriptor is what the caller uses.
 */
export function judge(
  supplied: ModelConnection,
  request: ResolutionRequest,
  snapshot: AuthoritySnapshot | null,
): { readonly refusal: RefusalReason } | { readonly canonical: ModelConnection } {
  if (snapshot === null) return { refusal: 'unknown-connection' };
  const canonical = snapshot.connection;
  if (canonical.revision !== supplied.revision) return { refusal: 'stale-revision' };
  if (modelConnectionFields.some((field) => canonical[field] !== supplied[field])) {
    return { refusal: 'connection-mismatch' };
  }
  if (canonical.workspace !== request.workspace) return { refusal: 'foreign-workspace' };
  if (canonical.audience !== request.deployment) return { refusal: 'audience-mismatch' };
  if (!snapshot.memberOfWorkspace) return { refusal: 'not-a-member' };
  if (!ownerIsGranted(canonical, request, snapshot)) return { refusal: 'not-granted' };
  return { canonical };
}

async function lookup(
  authority: ConnectionAuthority,
  request: ResolutionRequest,
  connectionId: string,
): Promise<AuthoritySnapshot | null | 'unavailable'> {
  try {
    return await authority.lookup(request, connectionId);
  } catch {
    return 'unavailable';
  }
}

/**
 * Create a resolver. Authority is consulted on every call, so a connection ID, a descriptor or a
 * capability advertisement alone grants nothing. The credential reader runs only after authority
 * passes, and authority is checked again once the credential arrives, so a revocation that lands
 * during the read discards the credential instead of returning it.
 */
export function createModelConnectionResolver(
  options: ModelConnectionResolverOptions,
): ModelConnectionResolver {
  const { authority, readCredential } = options;
  return {
    async resolve(connectionInput, requestInput) {
      // Snapshot both inputs before the first await: the caller may mutate them mid-read.
      const supplied: ModelConnection = Object.freeze({ ...connectionInput });
      const request: ResolutionRequest = Object.freeze({ ...requestInput });
      const first = await lookup(authority, request, supplied.id);
      if (first === 'unavailable') return refuse('authority-unavailable');
      const decision = judge(supplied, request, first);
      if ('refusal' in decision) return refuse(decision.refusal);
      let connection = decision.canonical;

      let credential: string | undefined;
      if (connection.auth !== 'none') {
        if (connection.reference === undefined) return refuse('missing-reference');
        let read: string | null;
        try {
          read = await readCredential(connection.reference);
        } catch {
          return refuse('credential-unavailable');
        }
        if (read === null) return refuse('credential-unavailable');
        const second = await lookup(authority, request, supplied.id);
        if (second === 'unavailable') return refuse('authority-unavailable');
        const recheck = judge(supplied, request, second);
        if ('refusal' in recheck) return refuse(recheck.refusal);
        connection = recheck.canonical;
        credential = read;
      }

      const handle: ModelConnectionHandle = {
        connectionId: connection.id,
        runtime: connection.runtime,
        mode: connection.auth,
        billing: connection.billing,
        purpose: connection.purpose,
        reveal: () => credential,
      };
      return { ok: true, handle };
    },
  };
}
