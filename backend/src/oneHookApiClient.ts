import { OneHook } from 'onehook-api-client';
import { HttpRequest, HttpResponse } from '@smithy/protocol-http';
import type { RequestSigner } from './oneHookDataClient';

/**
 * The generated OneHook backend client (`onehook-api-client`, built from OneHookBackend's Smithy model) that
 * every call this service makes to the OneHook backend goes through. Nothing here builds a URL or a body:
 * the SDK serializes each operation from the model, and this module only adds the two things the SDK leaves
 * to the caller:
 *
 *  - SigV4. The internal routes are `AWS_IAM`, so the serialized request is signed with {@link RequestSigner}
 *    (in production {@link SigV4RequestSigner}, credentials from the Azure managed identity exchanged for the
 *    federated AWS role) as the last step before it is sent.
 *  - The transport. Requests are sent with `fetchImpl` (the global `fetch` by default) and abort after
 *    `timeoutMs`; tests inject a fake `fetchImpl`. One attempt only: the callers decide what a failure means.
 *
 * The contract test (`__tests__/apiContract.test.ts`) fails on any other outbound HTTP call, and on an SDK
 * operation this service calls that is not an `auth: iam` operation of the backend manifest.
 *
 * One exception, kept here so the transport stays in one file: {@link PENDING_IAM_OPERATIONS}, IAM
 * operations the backend has specified but the pinned SDK does not ship yet (see there).
 */
export interface OneHookApiOptions {
  /** The backend base URL (custom domain or execute-api URL including the stage). */
  baseUrl: string;
  signer: RequestSigner;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

/** Signing failed (e.g. no resolvable AWS credentials): nothing was sent. */
export class OneHookSigningError extends Error {}

/** The HTTP status of a failed SDK call, or undefined when no response arrived (signing, network). */
export function httpStatusOf(error: unknown): number | undefined {
  const status = (error as { $metadata?: { httpStatusCode?: unknown } } | undefined)?.$metadata?.httpStatusCode;
  return typeof status === 'number' ? status : undefined;
}

/** The machine `code` of a OneHook error body (`{error, code}`), if the failed call carried one. */
export function errorCodeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** Headers the SDK adds for AWS retry bookkeeping; the OneHook backend does not read them. */
const SDK_ONLY_HEADERS = /^(amz-sdk-invocation-id|amz-sdk-request|x-amz-user-agent)$/i;

function urlOf(request: HttpRequest): URL {
  const url = new URL(`${request.protocol}//${request.hostname}${request.port ? `:${request.port}` : ''}${request.path}`);
  for (const [key, value] of Object.entries(request.query ?? {})) {
    for (const v of Array.isArray(value) ? value : [value]) if (v !== null && v !== undefined) url.searchParams.append(key, v);
  }
  return url;
}

/**
 * OneHook backend IAM operations this service calls that the pinned `onehook-api-client` does not have yet.
 * Each is sent by {@link callPendingIamOperation} below: built from this entry, SigV4-signed with the same
 * {@link RequestSigner} and sent with the same transport as the generated client's requests. The contract
 * test requires every entry to be `auth: iam` at this method and path once the backend manifest lists it;
 * then replace the call with the generated operation method and remove the entry.
 */
export const PENDING_IAM_OPERATIONS = {
  /** Chat `GetMessageCertificateKeys`: the JWKS that verifies the Chat service's message certificates. */
  GetMessageCertificateKeys: { method: 'GET', path: '/chat/message-certificates/keys' },
} as const;

export type PendingIamOperation = keyof typeof PENDING_IAM_OPERATIONS;

/** A failed {@link callPendingIamOperation}: `$metadata.httpStatusCode` as on a generated-client error. */
export class OneHookOperationError extends Error {
  constructor(message: string, readonly $metadata: { httpStatusCode?: number } = {}) {
    super(message);
  }
}

/**
 * Calls one {@link PENDING_IAM_OPERATIONS} entry (no input, JSON output). Signing failures throw
 * {@link OneHookSigningError}; a non-2xx answer or an unreadable body throws {@link OneHookOperationError}.
 */
export async function callPendingIamOperation(
  operation: PendingIamOperation,
  { baseUrl, signer, timeoutMs, fetchImpl = fetch }: OneHookApiOptions,
): Promise<unknown> {
  const { method, path } = PENDING_IAM_OPERATIONS[operation];
  const url = new URL(`${baseUrl.replace(/\/+$/, '')}${path}`);
  let headers: Record<string, string>;
  try {
    headers = await signer.sign({ method, url, headers: { accept: 'application/json' } });
  } catch (error: unknown) {
    throw new OneHookSigningError(`Failed to sign request: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
  const response = await fetchImpl(url.toString(), { method, headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    throw new OneHookOperationError(`${operation} returned ${response.status}`, { httpStatusCode: response.status });
  }
  try {
    return await response.json();
  } catch {
    throw new OneHookOperationError(`${operation} returned an unreadable body`, { httpStatusCode: response.status });
  }
}

export function createOneHookApiClient({ baseUrl, signer, timeoutMs, fetchImpl = fetch }: OneHookApiOptions): OneHook {
  const client = new OneHook({
    endpoint: baseUrl,
    maxAttempts: 1,
    // The model declares `@sigv4` (signing name `onehook`), but API Gateway verifies `execute-api` signatures:
    // the SDK's own signer is removed below and `signer` signs instead. The SDK's auth resolver still needs a
    // region and a credentials provider to run, so both are placeholders that are never used.
    region: 'unused',
    credentials: async () => ({ accessKeyId: 'unused', secretAccessKey: 'unused' }),
    requestHandler: {
      async handle(request: HttpRequest) {
        const response = await fetchImpl(urlOf(request).toString(), {
          method: request.method,
          headers: request.headers,
          ...(request.body !== undefined && request.body !== null ? { body: request.body as string } : {}),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const headers: Record<string, string> = {};
        response.headers?.forEach?.((value, key) => {
          headers[key] = value;
        });
        return {
          response: new HttpResponse({
            statusCode: response.status,
            headers,
            body: new Uint8Array(await response.arrayBuffer()),
          }),
        };
      },
    },
  });
  client.middlewareStack.remove('httpSigningMiddleware');
  client.middlewareStack.add(
    (next) => async (args) => {
      const request = args.request;
      if (HttpRequest.isInstance(request)) {
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(request.headers)) if (!SDK_ONLY_HEADERS.test(key)) headers[key] = value;
        try {
          request.headers = await signer.sign({
            method: request.method,
            url: urlOf(request),
            headers,
            ...(typeof request.body === 'string' ? { body: request.body } : {}),
          });
        } catch (error: unknown) {
          throw new OneHookSigningError(`Failed to sign request: ${error instanceof Error ? error.message : 'unknown error'}`);
        }
      }
      return next(args);
    },
    { step: 'finalizeRequest', name: 'oneHookSigV4', priority: 'low' },
  );
  return client;
}
