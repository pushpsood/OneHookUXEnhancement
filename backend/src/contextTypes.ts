import type {
  AiContextMatch,
  AiContextPolicy,
  AiVisibleProfile,
  SubscriptionTier,
} from 'onehook-api-client';
import type {
  EphemeralMessageContext as WireEphemeralMessageContext,
  ExcerptSpeaker,
  Mood,
} from './generated/mrOneHookModels';
import { MAX_ATTACHMENT_CERTIFICATES, MAX_CERTIFICATE_LENGTH, MAX_CERTIFICATES } from './messageCertificates';

// The API's own shapes are the generated MrOneHookService models (sdk/model/mr-onehook.smithy).
export type { Mood };

/**
 * One match-chat message as the prompt quotes it. Built by the server from a verified message certificate
 * (messageCertificates.ts), never taken from the app: `speaker` is the certified sender, `sentAt` the
 * certified time (ISO-8601), `text` the certified `T(m)`, cut to the excerpt budgets (`truncated`).
 */
export interface MessageExcerpt {
  speaker: ExcerptSpeaker;
  sentAt: string;
  text: string;
  truncated?: true;
}

export interface AuthenticatedPrincipal {
  subject: string;
  /** The verified token's membership tier (missing/unknown = Must). Never from the client. */
  membership: SubscriptionTier;
  permissions: Set<string>;
}

/**
 * A shape-checked `ephemeralMessageContext`: the generated shape with its flags resolved (absent = false).
 * The certificates are NOT verified yet; the chat route verifies them (messageCertificates.ts).
 */
export type EphemeralMessageContext = Required<WireEphemeralMessageContext>;

const COMPACT_JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** A string shaped like a compact JWS (three base64url segments), at most {@link MAX_CERTIFICATE_LENGTH}. */
export function isCompactJws(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_CERTIFICATE_LENGTH && COMPACT_JWS.test(value);
}

export interface ContextualChatInput {
  matchId?: string;
  message: string;
  includeProfile: boolean;
  includeMessageHistory: boolean;
  ephemeralMessageContext?: EphemeralMessageContext;
  contextRequestId?: string;
  persistSession: boolean;
  sessionId?: string;
  /** Attachment ids (UUIDs) to read for this turn, at most 3, without duplicates. */
  attachmentIds: string[];
  recommendationEvents?: string[];
  /**
   * Chat certificates (1 to 3, not verified yet) that bind this turn's match-chat files to their messages.
   * Their items bind files only and never become excerpts.
   */
  attachmentCertificates?: string[];
}

/**
 * Profile fields that come from a member's MATCHING profile. State sends them only while BOTH members'
 * matching profiles are ACTIVE (chat-only profiles, design §8.6); otherwise a participant carries only
 * `displayName`. Every one of them is optional and is never filled in or guessed here.
 */
export const MATCHING_PROFILE_FIELDS = [
  'pronouns',
  'bio',
  'interests',
  'communicationPreferences',
  'relationshipGoals',
] as const;

export type MatchingProfileFields = Omit<AiVisibleProfile, 'displayName'>;

/**
 * What the AI may see about one participant: the chat-profile display name, plus optional matching
 * fields. The backend's `AiVisibleProfile` (onehook-api-client), as State returns it.
 */
export type { AiVisibleProfile };

/**
 * An authorized, active match as the prompt builder uses it: the backend's `AiContextMatch` with each
 * participant reduced to its visible profile and the context policy flattened in.
 */
export type AiVisibleMatchContext = Pick<AiContextMatch, 'matchId'> & AiContextPolicy & {
  status: 'active';
  requestingUser: AiVisibleProfile;
  matchedUser: AiVisibleProfile;
};

export interface AdditionalContextRequest {
  searchTerms: string[];
  maxMessages: number;
  dateRange?: {
    from?: string;
    to?: string;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(record: Record<string, unknown>, key: string, maxLength = 256): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new Error(`Invalid ${key}`);
  }
  return value;
}

export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

/** The user's turn when files are sent with no text. */
export const ATTACHMENTS_ONLY_MESSAGE = 'Please look at the attached files.';

/**
 * Character allowances that fit `lengths` into `perItem` each and `total` overall, shared fairly (max-min):
 * short items keep all of their text and the long ones share what is left equally.
 */
export function fairAllowances(lengths: readonly number[], perItem: number, total: number): number[] {
  const wanted = lengths.map((length) => Math.max(0, Math.min(length, perItem)));
  if (wanted.reduce((sum, n) => sum + n, 0) <= total) return wanted;
  const allowances = new Array<number>(wanted.length).fill(0);
  const order = wanted.map((n, index) => ({ n, index })).sort((a, b) => a.n - b.n || a.index - b.index);
  let remaining = Math.max(0, total);
  for (let i = 0; i < order.length; i += 1) {
    const left = order.length - i;
    const share = Math.floor(remaining / left);
    const { n, index } = order[i]!;
    if (n <= share) {
      allowances[index] = n;
      remaining -= n;
      continue;
    }
    // Everyone from here wants more than an equal share: split what is left, the remainder to the earliest.
    const rest = order.slice(i).sort((a, b) => a.index - b.index);
    let extra = remaining - share * left;
    for (const item of rest) {
      allowances[item.index] = share + (extra > 0 ? 1 : 0);
      if (extra > 0) extra -= 1;
    }
    break;
  }
  return allowances;
}

/** `text` cut to at most `max` UTF-16 units, never inside a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (end > 0 && code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/**
 * The prompt's excerpts from verified certificate items: speaker = the certified sender, `sentAt` as ISO-8601,
 * the certified text (trimmed), cut to `perExcerpt` characters each and `total` overall by
 * {@link fairAllowances}, so certified text is never refused for its length.
 */
export function buildMessageExcerpts(
  items: ReadonlyArray<{ sender: ExcerptSpeaker; sentAt: number; text: string }>,
  perExcerpt: number,
  total: number,
): MessageExcerpt[] {
  const texts = items.map((item) => item.text.trim());
  const allowances = fairAllowances(texts.map((text) => text.length), perExcerpt, total);
  return items.map((item, index) => {
    const text = cut(texts[index]!, allowances[index]!);
    return {
      speaker: item.sender,
      sentAt: new Date(item.sentAt).toISOString(),
      text,
      ...(text.length < texts[index]!.length ? { truncated: true as const } : {}),
    };
  });
}

export function validCardEvents(events: unknown): events is string[] {
  return Array.isArray(events) && events.length <= 15 && events.every(e =>
    typeof e === 'string' && /^[a-f0-9-]{36}\.(open|dwell|skip)$/.test(e));
}

export function parseContextualChatInput(
  value: unknown,
  maxCharacters: number,
  maxAttachments = 3,
): ContextualChatInput {
  if (!isRecord(value)) throw new Error('Invalid request body');
  const matchId = value.matchId === undefined ? undefined : requiredString(value, 'matchId', 256);
  // Required, but may be empty when files are attached (checked below, once attachmentIds is read).
  if (typeof value.message !== 'string' || value.message.length > maxCharacters) throw new Error('Invalid message');
  const typedMessage = value.message.trim();

  const options = isRecord(value.contextOptions) ? value.contextOptions : {};
  const includeProfile = options.includeProfile === undefined ? true : options.includeProfile === true;
  const includeMessageHistory = options.includeMessageHistory === undefined
    ? true
    : options.includeMessageHistory === true;

  let ephemeralMessageContext: EphemeralMessageContext | undefined;
  if (value.ephemeralMessageContext !== undefined) {
    if (!matchId || !includeMessageHistory || !isRecord(value.ephemeralMessageContext)) {
      throw new Error('Ephemeral message context requires an authorized match and message-history option');
    }
    const context = value.ephemeralMessageContext;
    // Plain-text excerpts are not accepted: match messages come only as Chat certificates.
    if (!Array.isArray(context.certificates)
      || context.certificates.length < 1
      || context.certificates.length > MAX_CERTIFICATES
      || !context.certificates.every(isCompactJws)) {
      throw new Error('Invalid message certificates');
    }
    if (context.historyTruncated !== undefined && typeof context.historyTruncated !== 'boolean') {
      throw new Error('Invalid historyTruncated');
    }
    if (context.userConfirmed !== undefined && typeof context.userConfirmed !== 'boolean') {
      throw new Error('Invalid userConfirmed');
    }
    ephemeralMessageContext = {
      certificates: [...context.certificates as string[]],
      historyTruncated: context.historyTruncated === true,
      userConfirmed: context.userConfirmed === true,
    };
  }

  const contextRequestId = value.contextRequestId === undefined
    ? undefined
    : requiredString(value, 'contextRequestId', 64);
  if (contextRequestId && !isUuid(contextRequestId)) throw new Error('Invalid contextRequestId');

  const sessionOptions = isRecord(value.sessionOptions) ? value.sessionOptions : {};
  if (sessionOptions.persist !== undefined && typeof sessionOptions.persist !== 'boolean') {
    throw new Error('Invalid session persistence option');
  }
  if (sessionOptions.sessionId !== undefined
    && (typeof sessionOptions.sessionId !== 'string' || !isUuid(sessionOptions.sessionId))) {
    throw new Error('Invalid sessionId');
  }
  if (sessionOptions.sessionId !== undefined && sessionOptions.persist === false) {
    throw new Error('Cannot continue a session without persistence');
  }
  // Deprecated: at the plan's cap the least recently active session is always replaced. Still validated.
  if (sessionOptions.replaceLeastRecent !== undefined && typeof sessionOptions.replaceLeastRecent !== 'boolean') {
    throw new Error('Invalid replaceLeastRecent option');
  }
  let attachmentIds: string[] = [];
  if (value.attachmentIds !== undefined) {
    if (!Array.isArray(value.attachmentIds)
      || value.attachmentIds.length < 1
      || value.attachmentIds.length > maxAttachments
      || value.attachmentIds.some((id) => typeof id !== 'string' || !isUuid(id))) {
      throw new Error('Invalid attachmentIds');
    }
    attachmentIds = [...new Set((value.attachmentIds as string[]).map((id) => id.toLowerCase()))];
    if (attachmentIds.length !== value.attachmentIds.length) throw new Error('Duplicate attachmentIds');
  }
  // Certificates for this turn's match-chat files: only with a match and files (they bind files, nothing else).
  let attachmentCertificates: string[] | undefined;
  if (value.attachmentCertificates !== undefined) {
    if (!matchId || attachmentIds.length === 0
      || !Array.isArray(value.attachmentCertificates)
      || value.attachmentCertificates.length < 1
      || value.attachmentCertificates.length > MAX_ATTACHMENT_CERTIFICATES
      || !value.attachmentCertificates.every(isCompactJws)) {
      throw new Error('Invalid attachmentCertificates');
    }
    attachmentCertificates = [...value.attachmentCertificates as string[]];
  }
  // Files may be sent without text: the turn then asks Mr OneHook to look at them (saved and shown as such).
  if (typedMessage.length === 0 && attachmentIds.length === 0) throw new Error('Invalid message');
  const message = typedMessage || ATTACHMENTS_ONLY_MESSAGE;
  const persistSession = sessionOptions.persist === true || typeof sessionOptions.sessionId === 'string';

  const events = value.recommendationEvents;
  if (events !== undefined && (matchId || contextRequestId || attachmentIds.length || !validCardEvents(events))) {
    throw new Error('Invalid recommendation events');
  }
  return {
    ...(events && { recommendationEvents: [...new Set(events)] }),
    ...(matchId ? { matchId } : {}),
    message,
    includeProfile,
    includeMessageHistory,
    ...(ephemeralMessageContext ? { ephemeralMessageContext } : {}),
    ...(contextRequestId ? { contextRequestId } : {}),
    persistSession,
    ...(typeof sessionOptions.sessionId === 'string' ? { sessionId: sessionOptions.sessionId } : {}),
    attachmentIds,
    ...(attachmentCertificates ? { attachmentCertificates } : {}),
  };
}
