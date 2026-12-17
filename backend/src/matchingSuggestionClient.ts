import { span, dependencyFault } from './telemetry';
import type { RequestSigner } from './oneHookDataClient';
import type { MatchingStatusReader } from './matchingStatusClient';

/**
 * Records a member's OneHook suggestion in the OneHook Matching service (AWS).
 *
 * A member confirms a server-built, allowlisted preference in personal chat. This client rechecks the
 * matching mode and generation and sends it to Matching's IAM-only route
 * `POST {ONEHOOK_MATCHING_API_URL}/matching/internal/suggestions` with two proofs:
 *  - SigV4 with this service's federated AWS role (OneHook-MrOneHook-<stage>-Role): the caller is Mr OneHook;
 *  - the member's own Cognito ID token in `X-OneHook-Member-Token` (part of the signed headers): Matching
 *    verifies it and takes the member id and tier ONLY from it.
 * So this service can only record a suggestion for a member who is in a live session with it, never name
 * a member itself. The member's suggestion is replaced by a newer one; Matching enforces Super+.
 *
 * A suggestion is matching data about exactly one member, the one whose token it carries. Before sending
 * it, the client reads that member's matching mode from State and records only when it is ON (chat-only
 * profiles, design §8.6). OFF, ERASING and an unknown member are `MATCHING_OFF`; a failed status read is
 * `UNAVAILABLE` and nothing is sent (fail closed).
 * The prompt is never logged.
 */

// The outcome is this API's `SuggestionStatus` (mr-onehook.smithy); the suggestion itself is what
// Matching's RecordSuggestionInternal takes (matching.smithy, onehook-api-client).
export type { SuggestionStatus } from './generated/mrOneHookModels';
import type { SuggestionStatus } from './generated/mrOneHookModels';
import type { OneHook, RecordSuggestionInternalRequest } from 'onehook-api-client';
import { createOneHookApiClient, errorCodeOf, httpStatusOf } from './oneHookApiClient';
export type MatchSuggestion = Pick<RecordSuggestionInternalRequest, 'prompt' | 'reasoning'>;

/** The member a suggestion is for, as verified from their own token. */
export interface SuggestionMember {
  /** Verified token subject (the OneHook user id); used for the matching-status check. */
  userId: string;
  /** The member's verified Cognito ID token (proof of their session); Matching derives the member from it. */
  idToken: string;
}

export interface SuggestionRecorder {
  mode?(subject: string): ReturnType<MatchingStatusReader['get']>;
  record(member: SuggestionMember, suggestion: MatchSuggestion, generation?: number): Promise<SuggestionStatus>;
}

export const SUGGESTION_PROMPT_MIN = 3;
export const SUGGESTION_PROMPT_MAX = 1000;
export const SUGGESTION_REASONING_MAX = 280;

/** Bounds and cleans a model-produced suggestion; null when unusable. */
export function sanitizeMatchSuggestion(value: unknown): MatchSuggestion | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const clean = (v: unknown, max: number): string | null => {
    if (typeof v !== 'string') return null;
    // eslint-disable-next-line no-control-regex
    const text = v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    return text.length > max ? text.slice(0, max).trim() : text;
  };
  const prompt = clean(record.prompt, SUGGESTION_PROMPT_MAX);
  const reasoning = clean(record.reasoning, SUGGESTION_REASONING_MAX);
  if (!prompt || prompt.length < SUGGESTION_PROMPT_MIN || !reasoning) return null;
  return { prompt, reasoning };
}

export class MatchingSuggestionClient implements SuggestionRecorder {
  private readonly api: OneHook;

  constructor(
    baseUrl: string,
    signer: RequestSigner,
    timeoutMs: number,
    private readonly matchingStatus: MatchingStatusReader,
    fetchImpl: typeof fetch = fetch,
  ) {
    this.api = createOneHookApiClient({ baseUrl, signer, timeoutMs, fetchImpl });
  }

  mode(subject: string) { return span('matching.check', () => this.matchingStatus.get(subject)); }

  async record(member: SuggestionMember, suggestion: MatchSuggestion, generation?: number): Promise<SuggestionStatus> {
    if (!member.idToken || !member.userId) return 'UNAVAILABLE';
    try {
      const current = await this.mode(member.userId);
      if (current.status !== 'ON' || (generation !== undefined && current.generation !== generation)) return 'MATCHING_OFF';
    } catch {
      // Could not confirm matching is ON: record nothing.
      return 'UNAVAILABLE';
    }
    try {
      // Matching's `RecordSuggestionInternal`; Matching derives the member from their own ID token.
      await this.api.recordSuggestionInternal({ memberToken: member.idToken, ...suggestion });
      return 'RECORDED';
    } catch (error: unknown) {
      // 403 is PREMIUM_REQUIRED (tier gate), MATCHING_OFF (Matching holds no row for the member, e.g. an
      // opt-out raced the status read) or an IAM denial; only the first two carry a code. OneHook errors are
      // `{error: <human message>, code: <MACHINE_CODE>}`: the code is `code`, never `error`. Signing (no AWS
      // credentials), network and every other failure: nothing recorded.
      if (httpStatusOf(error) === 403) {
        const code = errorCodeOf(error);
        if (code === 'PREMIUM_REQUIRED') return 'PREMIUM_REQUIRED';
        if (code === 'MATCHING_OFF') return 'MATCHING_OFF';
      }
      dependencyFault('matching.write', error, 'degraded');
      return 'UNAVAILABLE';
    }
  }
}

/** Used when ONEHOOK_MATCHING_API_URL is not configured: nothing is recorded. */
export const disabledSuggestionRecorder: SuggestionRecorder = {
  record: async () => 'UNAVAILABLE',
};
