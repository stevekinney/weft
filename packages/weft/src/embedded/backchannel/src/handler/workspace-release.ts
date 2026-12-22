import type { Principal, WorkspaceIdentity } from '../principal.ts';
import type { OperationHandlerAuthenticate } from './operation-handler-authentication.ts';

function retainsWorkspaceAuthority(
  original: WorkspaceIdentity,
  current: WorkspaceIdentity,
): boolean {
  return (
    current.workspaceId === original.workspaceId &&
    current.actorId === original.actorId &&
    current.owner === original.owner &&
    current.actorKind === original.actorKind &&
    current.capabilities.includes('workspace:use') &&
    original.capabilities.every((capability) => current.capabilities.includes(capability))
  );
}

function retainsCredentialRevision(
  method: Principal['method'],
  original: WorkspaceIdentity,
  current: WorkspaceIdentity,
): boolean {
  return (
    (method !== 'browser-session' && method !== 'connector-token') ||
    current.membershipRevision === original.membershipRevision
  );
}

/** Recheck a workspace connection without allowing a credential to change its identity. */
export function createWorkspaceRevalidation(
  authenticate: OperationHandlerAuthenticate | undefined,
  request: Request,
  principal: Principal,
): (() => Promise<boolean>) | undefined {
  if (
    authenticate === undefined ||
    principal.method === 'unauthenticated' ||
    principal.workspace === undefined
  )
    return undefined;
  const original = structuredClone(principal.workspace);
  const method = principal.method;
  const subject = principal.subject;
  const scopes = [...principal.scopes];
  return async () => {
    try {
      const context = await authenticate(request);
      if (context instanceof Response) return false;
      const current = context.principal;
      const workspace = current?.workspace;
      return (
        current !== undefined &&
        workspace !== undefined &&
        current.method === method &&
        current.subject === subject &&
        retainsCredentialRevision(method, original, workspace) &&
        retainsWorkspaceAuthority(original, workspace) &&
        scopes.every((scope) => current.hasScope(scope))
      );
    } catch {
      return false;
    }
  };
}

/**
 * A request whose body ends only while `revalidate` still holds. A body arrives as slowly as its
 * sender likes, so a caller admitted on the headers can lose its authority before the last byte.
 * Whoever reads the body gets an error at its end in place of a whole body, and so has nothing to
 * act on. Nothing is buffered, so each reader's own size limit applies as before. A request with no
 * body is returned as it is: nothing waits between its admission and its handler.
 *
 * @example
 * ```ts
 * import { revalidateAfterBody } from '@lostgradient/backchannel';
 *
 * const request = new Request('http://localhost/write', { method: 'POST', body: 'value' });
 * const judged = revalidateAfterBody(request, async () => false);
 * console.log(await judged.text().catch(() => 'refused')); // refused
 * ```
 */
export function revalidateAfterBody(request: Request, revalidate: () => Promise<boolean>): Request {
  if (request.body === null) return request;
  const body = request.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      async flush() {
        if (!(await revalidate())) throw new Error('Workspace membership required');
      },
    }),
  );
  // A runtime that follows the Fetch Standard refuses a stream body without `duplex`.
  const init = { method: request.method, body, duplex: 'half' as const };
  return new Request(request, init);
}

/**
 * Answer a request with `respond`, judging the caller again when the body has arrived and before the
 * response is released. A request without `revalidate` has no authority to lose.
 */
export async function answerWithinWorkspace(
  request: Request,
  revalidate: (() => Promise<boolean>) | undefined,
  respond: (received: Request) => Promise<Response>,
): Promise<Response> {
  if (revalidate === undefined) return respond(request);
  let response: Response;
  try {
    response = await respond(revalidateAfterBody(request, revalidate));
  } catch (error) {
    // A reader that let the refused body's error through is answered as any other refusal.
    if (await revalidate()) throw error;
    response = new Response(null, { status: 403 });
  }
  return guardWorkspaceResponse(response, revalidate);
}

/** Check immediately before returning a response and before releasing each buffered body chunk. */
export async function guardWorkspaceResponse(
  response: Response,
  revalidate: (() => Promise<boolean>) | undefined,
): Promise<Response> {
  if (revalidate === undefined) return response;
  if (!(await revalidate())) {
    await response.body?.cancel();
    return new Response('Workspace membership required', { status: 403 });
  }
  if (response.body === null) return response;
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const frame = await reader.read();
      if (frame.done) {
        controller.close();
        return;
      }
      if (!(await revalidate())) {
        await reader.cancel();
        controller.close();
        return;
      }
      controller.enqueue(frame.value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
