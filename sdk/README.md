# onehook-mr-onehook-client

Generated TypeScript/JavaScript client, OpenAPI contract, and multi-platform route manifest for **Mr OneHook** (`MrOneHookService`), OneHook's assistant for product help, matchmaking, date planning and relationship support. The SDK covers 18 operations, including rating a reply and reviewing feedback in the gamma Admin portal.

Works in **Node.js (>= 18)**, **browsers** (Fetch), and **React Native**, with CommonJS, ESM, and full TypeScript declarations.

---

## Table of Contents

- [Installation](#installation)
- [Environments & Base URLs](#environments--base-urls)
- [Quick Start](#quick-start)
  - [Aggregated Client (`MrOneHookService`) vs. Modular Client (`MrOneHookServiceClient`)](#aggregated-client-mronehookservice-vs-modular-client-mronehookserviceclient)
  - [Public Routes (No Auth)](#public-routes-no-auth)
  - [Member Routes (Cognito ID Token)](#member-routes-cognito-id-token)
- [Client Configuration & Important Runtime Notes](#client-configuration--important-runtime-notes)
  - [1. `endpoint` is required](#1-endpoint-is-required)
  - [2. Token Refresh & Memoization Gotcha (`token`)](#2-token-refresh--memoization-gotcha-token)
  - [3. Default Retries (`maxAttempts`) & Idempotency](#3-default-retries-maxattempts--idempotency)
    - [Sending a member turn](#sending-a-member-turn)
  - [4. Rate Limits, Payload Limits & Feature Gates](#4-rate-limits-payload-limits--feature-gates)
- [Common Workflows](#common-workflows)
  - [Connection Chat & the `needsMoreContext` Local-Search Loop](#connection-chat--the-needsmorecontext-local-search-loop)
  - [Saved Chat Sessions & LRU Eviction](#saved-chat-sessions--lru-eviction)
  - [Continuing a task across turns](#continuing-a-task-across-turns)
  - [Rating an assistant reply](#rating-an-assistant-reply)
  - [Attachments: Upload, Poll, Chat, and Download (Pro Only)](#attachments-upload-poll-chat-and-download-pro-only)
  - [Mr OneHook Pro Subscriptions & Membership Continuation](#mr-onehook-pro-subscriptions--membership-continuation)
- [Error Handling](#error-handling)
  - [How Errors Deserialize at Runtime](#how-errors-deserialize-at-runtime)
  - [Modeled Exception Classes](#modeled-exception-classes)
  - [Member & Public Error Codes Reference](#member--public-error-codes-reference)
- [Package Exports, Route Manifest & Native Assets](#package-exports-route-manifest--native-assets)
- [API Operations Reference](#api-operations-reference)
  - [Overview Table](#overview-table)
  - [`GetHealth`](#gethealth)
  - [`PublicProductChat`](#publicproductchat)
  - [`ProductConnectionChat`](#productconnectionchat)
  - [`ReviewChatFeedback`](#reviewchatfeedback)
  - [`SubmitChatFeedback`](#submitchatfeedback)
  - [`ListChatSessions`](#listchatsessions)
  - [`GetChatSession`](#getchatsession)
  - [`DeleteChatSession`](#deletechatsession)
  - [`UploadChatAttachment`](#uploadchatattachment)
  - [`GetChatAttachment`](#getchatattachment)
  - [`GetChatAttachmentContent`](#getchatattachmentcontent)
  - [`GetMrOneHookPro`](#getmronehookpro)
  - [`PurchaseMrOneHookPro`](#purchasemronehookpro)
  - [`UpdateMrOneHookProAutoRenew`](#updatemronehookproautorenew)
  - [`ContinueMrOneHookProAfterMembership`](#continuemronehookproaftermembership)
  - [`CancelMrOneHookProContinuation`](#cancelmronehookprocontinuation)
  - [`DismissMrOneHookProNotice`](#dismissmronehookpronotice)
- [Client & Protocol Types Reference](#client--protocol-types-reference)
- [Models & Types Reference](#models--types-reference)
- [Enums Reference](#enums-reference)

---

## Installation

```bash
npm install onehook-mr-onehook-client
# or
yarn add onehook-mr-onehook-client
# or
pnpm add onehook-mr-onehook-client
```

---

## Environments & Base URLs

| Stage | Endpoint URL | Notes |
|---|---|---|
| Gamma | `https://chatbot.gamma.onehook.club` | Use for integration tests. Includes member sessions, feedback, Pro with fake payments and attachments. |
| Production | `https://chatbot.onehook.club` | Configured hostname only. Deployment is separately gated. Verify availability before configuring a client. |

Use a member Cognito ID token for member calls. `ReviewChatFeedback` uses a separate portal super-admin identity. Keep that client out of member-facing code.

---

## Quick Start

### Aggregated Client (`MrOneHookService`) vs. Modular Client (`MrOneHookServiceClient`)

The package exports two client classes (alongside the low-level Smithy `__Client` and `$Command` base classes):

1. **`MrOneHookService`** — aggregated client with convenience methods (`client.productConnectionChat(...)`, `client.getHealth()`, etc.) and `.send(command)`.
2. **`MrOneHookServiceClient`** — modular, tree-shakeable client used with individual `*Command` classes (`await client.send(new ProductConnectionChatCommand(...))`). Ideal for browser bundles.

### Public Routes (No Auth)

Public endpoints (`GetHealth` and `PublicProductChat`) do not require a `token` configuration.

```ts
import { MrOneHookService } from "onehook-mr-onehook-client";

const client = new MrOneHookService({
  endpoint: "https://chatbot.gamma.onehook.club",
});

// 1. Health check
const health = await client.getHealth();
console.log(health.status, health.timestamp);

// 2. Anonymous homepage mascot chat
const answer = await client.publicProductChat({
  messages: [{ role: "user", content: "What makes OneHook different?" }],
  userDemographics: { gender: "woman", sexualPreference: "men" },
});
// Render answer.reply with answer.mood in the UI.
```

### Member Routes (Cognito ID Token)

All `/api/member/*` operations require the member's **Amazon Cognito ID token** (not the Cognito access token) as a Bearer token. The backend validates `aud` against the Cognito app client ID and reads `sub` plus the membership tier claim (`custom:subscriptionTier` or `cognito:groups`).

```ts
import {
  MrOneHookServiceClient,
  ProductConnectionChatCommand,
  type ProductConnectionChatCommandInput,
} from "onehook-mr-onehook-client";

function jwtExpiration(idToken: string): Date {
  const segment = idToken.split(".")[1];
  if (!segment) return new Date(0);
  const base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
  const payload = JSON.parse(atob(padded)) as { exp?: number };
  return payload.exp ? new Date(payload.exp * 1000) : new Date(0);
}

export async function askAsMember(getCurrentCognitoIdToken: () => Promise<string>) {
  const client = new MrOneHookServiceClient({
    endpoint: "https://chatbot.gamma.onehook.club",
    token: async () => {
      const idToken = await getCurrentCognitoIdToken();
      return { token: idToken, expiration: jwtExpiration(idToken) };
    },
  });

  const input: ProductConnectionChatCommandInput = {
    idempotencyKey: crypto.randomUUID(),
    message: "How should I start a conversation with someone who loves hiking?",
    sessionOptions: { persist: true },
  };

  const result = await client.send(new ProductConnectionChatCommand(input));
  // Render the reply and retain the session reference for this signed-in member.
  return result;
}
```

### CommonJS, Browser & React Native

- **CommonJS (Node.js):**
  ```js
  const { MrOneHookService } = require("onehook-mr-onehook-client");
  const { API_OPERATIONS } = require("onehook-mr-onehook-client/manifest");
  ```
- **Browser / Bundlers:** `package.json` maps the `browser` condition to `dist-es/runtimeConfig.browser` (Fetch API + `@aws-crypto/sha256-browser`).
- **React Native:** `package.json` maps the `react-native` field to `dist-es/runtimeConfig.native` (Fetch API + `@aws-crypto/sha256-js`).

---

## Client Configuration & Important Runtime Notes

### 1. `endpoint` is required

`MrOneHookServiceClientConfig` extends Smithy's `CustomEndpointsInputConfig`. Because `MrOneHookService` has no built-in region endpoint table, **you must pass `endpoint`** (e.g. `"https://chatbot.gamma.onehook.club"`). Omitting `endpoint` throws a `TypeError` when any command runs.

### 2. Token Refresh & Memoization Gotcha (`token`)

The generated auth scheme resolver wraps `config.token` with Smithy's `memoizeIdentityProvider` (`EXPIRATION_MS = 300_000` ms / 5 minutes):

- If your `token` provider returns `{ token }` **without** `expiration`, Smithy treats the token as constant and **caches the first token for the lifetime of the client instance**, which will eventually cause `401 INVALID_ACCESS_TOKEN` once the Cognito ID token expires.
- **Always include `expiration: new Date(exp * 1000)`** from the JWT `exp` claim (the `jwtExpiration` helper above uses `atob` and works in browsers, React Native, and Node.js 18+). Smithy caches the token while more than 5 minutes remain and automatically invokes your provider again once within 5 minutes of expiry.
- Avoid returning an arbitrary short expiration under 5 minutes (such as `Date.now() + 60_000`) when a real `exp` is available, because Smithy treats tokens within 5 minutes of expiry as expired and re-invokes the provider immediately.
- You can also pass a static `{ token: idToken }` if you construct a new client per request.
- Always call `client.destroy()` in short-lived Node.js scripts or servers when shutting down to close idle HTTP keep-alive sockets.

### 3. Default Retries (`maxAttempts`) & Idempotency

- By default, Smithy uses `standard` retry mode with `maxAttempts: 3`.
- Responses with HTTP **`429`**, **`500`**, and **`503`** are retried automatically up to `maxAttempts`. Client statuses (`400`, `401`, `402`, `403`, `404`, `409`, `413`, `415`) are never retried automatically.
- To handle `429` or `503` immediately in UI without automatic backoff delays, configure `maxAttempts: 1`.
- Assign a fresh UUID v4 to each new operation. Send it as `idempotencyKey` (`Idempotency-Key` header). Reuse that key and the identical body when retrying a transport failure.
  - `ProductConnectionChat` (optional, recommended — becomes `requestId` and prevents duplicate turn storage on retry)
  - `PurchaseMrOneHookPro` (**required** — prevents double charges)
  - `ContinueMrOneHookProAfterMembership` (**required**)

#### Sending a member turn

The application supplies a token provider and the SDK sends JSON. Keep the key with the in-flight message until the outcome is known. A context continuation is a new operation. This sequence shows a client configured with a token provider and `maxAttempts: 3`.

```mermaid
sequenceDiagram
  accTitle: Member authentication, retries and response handling
  autonumber
  participant App
  participant SDK as Smithy client
  participant Auth as Token provider
  participant API as Mr OneHook
  App->>SDK: Send turn with UUID and optional session ID
  opt No cached token or near expiry
    SDK->>Auth: Request current credentials
    Auth-->>SDK: ID token and expiration
  end
  SDK->>API: Authenticated POST
  opt Eligible transient failure
    API-->>SDK: Retryable error
    SDK->>SDK: Back off within attempt budget
    SDK->>API: Same body and idempotency key
  end
  alt Final answer
    API-->>SDK: Reply and session metadata if saved
    SDK-->>App: Display reply and retain session ID
  else More context allowed and needed
    API-->>SDK: Bounded context request
    SDK-->>App: Select and certify messages locally
    App->>SDK: New UUID and original contextRequestId
  else Refusal or retries exhausted
    API-->>SDK: Error response
    SDK-->>App: Handle status and service code
  end
```

A duplicate can return a stored answer only while the session and exchange remain accessible. If the journal reports a conflict, reconcile with the [saved session](#saved-chat-sessions--lru-eviction) before offering to submit another turn. See [error handling](#error-handling) for the runtime exception shape.

### 4. Rate Limits, Payload Limits & Feature Gates

- **Member rate limits** are per member and per API replica. Most member routes share 20 requests per minute. `SubmitChatFeedback` has its own 20 requests per minute and `GetChatAttachment` has 60 for status polling. Feedback consumes no daily chat quota.
- **Public chat rate limit:** **10 requests/minute per client IP** (`429`).
- **JSON body cap:** **32 KB**, **256 KB** on `ProductConnectionChat` (its body carries message certificates) (`413 PAYLOAD_TOO_LARGE` / `PayloadTooLargeError`).
- **Attachment upload cap:** **1 byte to 5 MiB** raw binary body (`413 ATTACHMENT_TOO_LARGE`).
- **Feature gates:**
  - `404 ENDPOINT_NOT_FOUND` on member routes means contextual AI (or Pro) is turned off on that stage.
  - `503 CONTEXT_NOT_CONFIGURED` means it is enabled on the stage but missing required server configuration.
  - `403` is never an environment availability gate — it indicates plan/policy refusals (`PRO_REQUIRED`, `CHAT_SESSION_NOT_INCLUDED_IN_TIER`, `MESSAGE_CONTEXT_NOT_ALLOWED`) or a refused message certificate (`MESSAGE_CERTIFICATE_INVALID`).

---

## Common Workflows

### Connection Chat & the `needsMoreContext` Local-Search Loop

Match messages are end-to-end encrypted on the user's device and never stored on Mr OneHook's servers. Mr OneHook accepts match messages **only as message certificates** issued by the OneHook Chat service: the app reveals the selected messages to Chat (`POST /chat/messages/certify`, `CertifyMessages`, `purpose: "mr_onehook"`), Chat checks each one against the commitment stored when it was sent, refuses the partner's messages while the partner does not allow sharing with Mr OneHook (`restrictMrOneHook`), and signs a certificate (compact JWS, ES256) naming the member, the match and, per message, its sender (`self` / `match`), time, kind and text. The app sends the certificates in `ephemeralMessageContext.certificates` (1 to 8, at most 30 messages in total, none twice). Mr OneHook verifies them (Chat's signature, `aud: mr-onehook`, `purpose: mr_onehook`, `sub` = the signed-in member, `matchId` = the request's, not expired) and builds the excerpts itself, trimming long text fairly to 4,000 characters per message and 12,000 in total. A refused certificate is `403 MESSAGE_CERTIFICATE_INVALID`: certify again once, then show an error. Plain-text excerpts are not accepted.

Mr OneHook can ask the app for more messages via `needsMoreContext` + `contextRequest`; the answer carries certificates too:

```ts
import { MrOneHookService } from "onehook-mr-onehook-client";

async function askAboutMatch(
  client: MrOneHookService,
  matchId: string,
  question: string,
  // Searches the decrypted local store; returns the ids of the matching, verifiable messages.
  searchLocalMessages: (opts: {
    matchId: string;
    searchTerms: string[];
    maxMessages: number;
    from?: string;
    to?: string;
  }) => Promise<string[]>,
  // Reveals those messages to the Chat service (CertifyMessages, purpose "mr_onehook"); returns its certificates.
  certify: (matchId: string, messageIds: string[]) => Promise<string[]>,
) {
  const initial = await searchLocalMessages({ matchId, searchTerms: [], maxMessages: 10 });

  const first = await client.productConnectionChat({
    idempotencyKey: crypto.randomUUID(),
    matchId,
    message: question,
    contextOptions: { includeProfile: true, includeMessageHistory: true },
    ephemeralMessageContext: initial.length
      ? { certificates: await certify(matchId, initial), historyTruncated: true, userConfirmed: true }
      : undefined,
    sessionOptions: { persist: true },
  });

  if (!first.needsMoreContext || !first.contextRequest) {
    return first;
  }

  // Search decrypted local storage using Mr OneHook's bounded request
  const more = await searchLocalMessages({
    matchId,
    searchTerms: first.contextRequest.searchTerms,
    maxMessages: first.contextRequest.maxMessages,
    from: first.contextRequest.dateRange?.from,
    to: first.contextRequest.dateRange?.to,
  });

  // Retry with contextRequestId and certificates for the newly selected messages
  return client.productConnectionChat({
    idempotencyKey: crypto.randomUUID(),
    matchId,
    message: question,
    contextRequestId: first.contextRequest.requestId,
    ephemeralMessageContext: {
      certificates: await certify(matchId, more),
      historyTruncated: true,
      userConfirmed: true,
    },
    sessionOptions: { persist: true },
  });
}
```

### Saved Chat Sessions & LRU Eviction

Every signed-in member may persist conversations (when `CHAT_SESSION_STORAGE_ENABLED=true`):

- **Free plan (`FREE`):** up to **1** saved session, **10** messages per UTC day (look for `remainingMessages` on chargeable Free turns).
- **Pro plan (`PRO`):** up to **3** saved sessions, **unlimited** messages (subject to 20 req/min rate limit), and file attachments.
- Starting a new session (`sessionOptions: { persist: true }` without `sessionId`) when already at the plan cap automatically evicts the least recently active session(s) and returns their IDs in `evictedSessionIds`.
- Continuing a session (`sessionOptions: { sessionId }`) implies persistence (never combine `sessionId` with `persist: false`).
- `sessionOptions.replaceLeastRecent` is deprecated and ignored (LRU replacement is automatic).

To restore a conversation after relaunch, call `listChatSessions({})` and then `getChatSession({ sessionId })` for the selected entry. Render the returned messages and any saved ratings. A new `persist: true` request without the previous ID starts another session and may evict the one the member wanted to continue.

### Continuing a task across turns

Reuse the session ID for a follow-up. Give each distinct message its own key. The example uses a personal conversation and does not change Discover preferences.

```ts
import type { MrOneHookService } from "onehook-mr-onehook-client";

export async function planTogether(client: MrOneHookService) {
  const first = await client.productConnectionChat({
    idempotencyKey: crypto.randomUUID(),
    message: "Help me plan a date.",
    sessionOptions: { persist: true },
  });
  const sessionId = first.session?.sessionId;
  if (!sessionId) throw new Error("A saved session is required for this follow-up");

  return client.productConnectionChat({
    idempotencyKey: crypto.randomUUID(),
    message: "Make it a pottery date. Don't save anything.",
    sessionOptions: { sessionId },
  });
}
```

#### Profile cards in personal chat

Send “Find me someone who likes music” as a personal text turn with no `matchId`, attachments or context retry. The server calls Matching. The SDK caller does not fetch a Discover deck, send coordinates, change preferences or choose a model.

1. Render the reply even when there are no cards. A `nextStep` with `kind` equal to `matches` can be a clarification. Show up to five [cards](#chatrecommendation) only when the step is unexpired and has both `profiles` and a `viewPass`. Show each `reason` and the optional `difference` beside its profile.
2. Resolve an optional `photoKey` as a thumbnail with the viewer-bound pass. Request the full read-only profile on tap. Loading an image alone generates no event.
3. Queue the opaque `receipt` plus `.open`, `.dwell` after ten seconds in preview, or `.skip`. Use `SubmitRecommendationEvents` immediately. Older clients can still send up to 15 entries in `recommendationEvents` on a personal text turn. Keep reply ratings separate. A skip does not send a swipe.
4. The step lasts five minutes. Check both `expiresAt` and pass validity before opening a preview. Never log or persist the cards, photo keys, passes or receipts. An idempotent replay or restored transcript does not reissue them. Ask for a fresh turn after expiry.

Keep the same conversation for “Show just one”. A switch to “Show me more date ideas” leaves the profile flow. A typed reply or a suggested response starts a new turn with a new idempotency key. A previous confirmation code cannot save a Discover preference.

The generated client consumes JSON. A custom HTTP client can request `Accept: text/event-stream` on a member turn. Display `progress` phases while waiting and render answer text only on `result`. Handle both an initial HTTP error and a terminal `failure` event. If the connection drops without a terminal event, retry the same turn with the original body and key.

### Rating an assistant reply

Offer thumbs up and down only when the reply carries a `feedbackToken`. Explain that submitting feedback retains a limited review record separately from chat history, even if the member later deletes the session. Submit the vote immediately, lock the choice and make the optional note easy to dismiss. A vote succeeds without an explanation.

```ts
import type { MrOneHookService } from "onehook-mr-onehook-client";

export async function rateReply(
  client: MrOneHookService, feedbackToken: string, helpful: boolean,
) {
  const result = await client.submitChatFeedback({ feedbackToken, helpful });
  return result.rating;
}

export async function explainVote(
  client: MrOneHookService, feedbackToken: string, helpful: boolean, note: string,
) {
  const detail = note.trim();
  if (!detail) return;
  return client.submitChatFeedback({ feedbackToken, helpful, detail });
}
```

- Send the same token and original choice for the optional note. Use the server’s `rating.explainUntil` and `hasDetail` to determine whether the editor is available. See [SubmitChatFeedback](#submitchatfeedback) for the typing extension and conflict codes.
- After an interrupted submission, request `statusOnly: true` with the original choice. Use `rating` from a conflict or a restored assistant message to keep the vote locked across devices. Keep drafts, notes and tokens out of logs.
- `accepted` describes the submission. `reviewed` describes intake processing. Neither field claims that an engineering fix has shipped.

### Attachments: Upload, Poll, Chat, and Download (Pro Only)

File attachments require **Mr OneHook Pro** (`PRO`) and are never supported on the public route. The server detects the true file format from the raw bytes (not the filename or `Content-Type` header alone).

**Supported formats (1 byte to 5 MiB):**

| `AttachmentKind` | Supported Formats | Processing Notes |
|---|---|---|
| `image` | PNG, JPEG, GIF, WebP, HEIC | Vision description + OCR text (HEIC is converted to JPEG on the server; upload the original bytes). |
| `document` | PDF, DOCX, XLSX, PPTX | Document Intelligence (`prebuilt-read`, up to 50 pages). Non-Office ZIPs & archive bombs are rejected (`415`). |
| `text` | TXT, MD, CSV, TSV, VTT, SRT, JSON, LOG | Must be valid UTF-8 without NUL bytes. |
| `audio` | MP3, M4A, WAV, OGG, FLAC, WebM (`audio/*`) | Speech transcription (raw AAC ADTS is not supported). |
| `video` | MP4, MOV, WebM (`video/*`) | Sound transcription + up to 6 keyframes described. |

```ts
import { MrOneHookService } from "onehook-mr-onehook-client";

async function chatWithFile(
  client: MrOneHookService,
  fileBytes: Uint8Array,
  rawName: string,
  mimeType: string,
) {
  // 1. Upload raw bytes (X-Attachment-Name must be percent-encoded UTF-8)
  const { attachment } = await client.uploadChatAttachment({
    contentType: mimeType,
    fileName: encodeURIComponent(rawName),
    body: fileBytes,
  });

  // 2. Poll GetChatAttachment (60 req/min dedicated budget) until READY or FAILED
  let current = attachment;
  while (current.status === "PROCESSING") {
    await new Promise((r) => setTimeout(r, 1000));
    const polled = await client.getChatAttachment({
      attachmentId: current.attachmentId,
    });
    current = polled.attachment;
  }

  if (current.status === "FAILED") {
    throw new Error(`Attachment failed: ${current.failureReason ?? "UNKNOWN"}`);
  }

  // 3. Send in ProductConnectionChat (message may be "" when attachmentIds is non-empty)
  const reply = await client.productConnectionChat({
    idempotencyKey: crypto.randomUUID(),
    message: "",
    attachmentIds: [current.attachmentId],
    sessionOptions: { persist: true },
  });

  // 4. Later, download the member's own upload bytes to render in a reopened session
  const downloaded = await client.getChatAttachmentContent({
    attachmentId: current.attachmentId,
  });
  const textOrBytes = downloaded.body; // Uint8ArrayBlobAdapter (extends Uint8Array)

  return { reply, downloadedContentType: downloaded.contentType, size: textOrBytes.byteLength };
}
```

> **Match-chat files:** When uploading a file decrypted from a match chat, set `matchId` (`X-Attachment-Match-Id`) and `messageId` (`X-Attachment-Message-Id`, the chat message holding the file), both or neither. No certificate is sent with the upload (a long caption would exceed the 16 KiB header limit). Upload the **original file bytes** (no HEIC to JPEG conversion): Mr OneHook records their SHA-256, and the file stays **unbound** (no `sender`) until a chat turn binds it. The `ProductConnectionChat` turn that sends its id in `attachmentIds` must carry a Chat certificate (`CertifyMessages`, `purpose: "mr_onehook"`) holding that message, either in `attachmentCertificates` (1 to 3; these items only bind files and never become excerpts, so the member's own file works even when message history is not allowed) or in `ephemeralMessageContext.certificates`. The certified item must be a file whose `attachment.sha256` equals the uploaded bytes' SHA-256 (`400 ATTACHMENT_HASH_MISMATCH` otherwise); no certified item for the message is `403 MESSAGE_CERTIFICATE_INVALID`. Who sent the file comes from the item; a file the other person sent needs the match's `messageHistoryAllowed` and `includeMessageHistory` (`403 MESSAGE_CONTEXT_NOT_ALLOWED`). The two certificate lists hold at most 30 unique messages together; a message in both must be certified identically. Match-chat files can be used for one turn of that specific `matchId`, are never stored permanently (`ChatAttachmentRef.attachmentId` is omitted in saved sessions), and `GetChatAttachmentContent` returns `404` for them.

```ts
import { MrOneHookService } from "onehook-mr-onehook-client";

// A file from the match chat: upload it, then bind it in the turn with a certificate for its message.
async function askAboutMatchFile(
  client: MrOneHookService,
  matchId: string,
  file: { messageId: string; name: string; mimeType: string; originalBytes: Uint8Array },
  // Reveals the messages to the Chat service (CertifyMessages, purpose "mr_onehook"); returns its certificates.
  certify: (matchId: string, messageIds: string[]) => Promise<string[]>,
) {
  const { attachment } = await client.uploadChatAttachment({
    contentType: file.mimeType,
    fileName: encodeURIComponent(file.name),
    body: file.originalBytes,
    matchId,
    messageId: file.messageId,
  });
  // ... poll getChatAttachment until READY ...
  return client.productConnectionChat({
    message: "What is in this photo?",
    matchId,
    attachmentIds: [attachment.attachmentId],
    attachmentCertificates: await certify(matchId, [file.messageId]),
  });
}
```

### Mr OneHook Pro Subscriptions & Membership Continuation

Mr OneHook Pro can come from a standalone Pro subscription (`SUBSCRIPTION`), an eligible OneHook membership tier such as Infinity (`MEMBERSHIP`), or complimentary grace time after a cancelled membership (`COMPLIMENTARY`).

- Call `GetMrOneHookPro` (`client.getMrOneHookPro()`) to render the current `plan`, `source`, `canPurchase`, `offers` (`priceMinor` in minor currency units such as paise, e.g. `79900` for ₹799), `limits`, `attachmentUsage`, `subscription`, and `notices`.
- Call `PurchaseMrOneHookPro` (`client.purchaseMrOneHookPro(...)`) with a UUID `idempotencyKey`, `billingPeriod` (`"MONTHLY"` or `"YEARLY"`), and `paymentToken` (StoreKit 2 signed transaction JWS in production; in **gamma**, the fake provider accepts `"fake-ok"`, `"fake-decline"`, `"fake-decline-renewal"`, or `"fake-error"`).
- Call `UpdateMrOneHookProAutoRenew` (`client.updateMrOneHookProAutoRenew({ autoRenew: false })`) to cancel at period end or re-enable renewal.
- If a member is cancelling a membership that includes Pro, call `ContinueMrOneHookProAfterMembership` (`client.continueMrOneHookProAfterMembership(...)`) with an `idempotencyKey` to schedule Pro for when their membership ends, or `CancelMrOneHookProContinuation` (`client.cancelMrOneHookProContinuation()`) to withdraw before the first charge.
- Dismiss read notices via `DismissMrOneHookProNotice` (`client.dismissMrOneHookProNotice({ noticeId })`).

---

## Error Handling

### How Errors Deserialize at Runtime

All service errors extend `MrOneHookServiceServiceException` (from `onehook-mr-onehook-client`).

**Important runtime detail:** The Mr OneHook Express backend returns JSON bodies shaped as `{"error": "<CODE or message>", "requestId"?: "...", ...}` **without** an `x-amzn-errortype` header or `code` / `__type` field. Because Smithy's `restJson1` protocol looks for `x-amzn-errortype`, `code`, or `__type` to instantiate a specific error subclass, responses from the Express server are normally thrown as `MrOneHookServiceServiceException` with:

- `err.$metadata.httpStatusCode` — HTTP status code (e.g. `400`, `401`, `402`, `403`, `404`, `409`, `413`, `415`, `429`, `500`, `503`)
- `err.name` — the status code string (e.g. `"402"`) or the subclass name if a gateway sets `x-amzn-errortype`
- `err.error` — the stable `UPPER_SNAKE_CASE` error code on member routes (or human-readable message on public routes)
- `err.requestId` — present on `ProductConnectionChat` failures after auth and rate-limiting
- `err.remainingMessages` — `0` on `402 MESSAGE_LIMIT_REACHED`
- `err.retryAt` — ISO-8601 timestamp on `429 ATTACHMENT_PROCESSING_UNAVAILABLE`
- `err.maxSessions` / `err.sessions` — optional session info on `409 CHAT_SESSION_LIMIT_REACHED`

For reliable handling across both direct Express responses and typed gateways, check `err instanceof MrOneHookServiceServiceException` and read `$metadata?.httpStatusCode` and `error`:

```ts
import {
  MrOneHookServiceServiceException,
  type ChatSessionSummary,
} from "onehook-mr-onehook-client";

export type MrOneHookApiError = MrOneHookServiceServiceException & {
  error?: string;
  requestId?: string;
  remainingMessages?: number;
  retryAt?: string;
  maxSessions?: number;
  sessions?: ChatSessionSummary[];
};

export function handleMrOneHookError(err: unknown): never {
  if (err instanceof MrOneHookServiceServiceException) {
    const apiErr = err as MrOneHookApiError;
    const status = apiErr.$metadata?.httpStatusCode;
    const code = apiErr.error;

    if (status === 401) {
      // AUTH_REQUIRED or INVALID_ACCESS_TOKEN -> refresh Cognito ID token / prompt sign-in
    } else if (status === 402 && code === "MESSAGE_LIMIT_REACHED") {
      // Free daily quota spent -> show Mr OneHook Pro upgrade prompt
    } else if (status === 429 && code === "ATTACHMENT_PROCESSING_UNAVAILABLE") {
      // Monthly or burst attachment budget exceeded -> show apiErr.retryAt; chat still works
    }
    throw new Error(`Mr OneHook API error (${status ?? "unknown"}): ${code ?? apiErr.message}`);
  }
  throw err;
}
```

### Modeled Exception Classes

When an HTTP proxy or test harness includes `x-amzn-errortype`, Smithy instantiates the corresponding exported subclass (all extend `MrOneHookServiceServiceException`):

| Exception Class | HTTP Status | Fault | Properties | Notes |
|---|---|---|---|---|
| `BadRequestError` | `400` | `client` | `error`, `requestId` (optional) | Invalid request body, headers, or model refusal |
| `UnauthorizedError` | `401` | `client` | `error`, `requestId` (optional) | Missing or invalid Cognito ID token |
| `MessageLimitReachedError` | `402` | `client` | `error`, `remainingMessages`, `requestId` (optional) | Free plan daily message cap (10/day) reached (`remainingMessages: 0`) |
| `PaymentDeclinedError` | `402` | `client` | `error`, `requestId` (optional) | Payment provider declined Pro purchase |
| `ForbiddenError` | `403` | `client` | `error`, `requestId` (optional) | Tier/policy refusal (`PRO_REQUIRED`, `MESSAGE_CONTEXT_NOT_ALLOWED`, etc.) or public `honeypot` |
| `NotFoundError` | `404` | `client` | `error`, `requestId` (optional) | Missing resource, hidden match, or disabled feature (`ENDPOINT_NOT_FOUND`) |
| `FeedbackConflictError` | `409` | `client` | `error`, optional `requestId` and `rating` | Immutable feedback or closed window |
| `ConflictError` | `409` | `client` | `error`, `requestId` (optional) | Pro state conflict or `ATTACHMENT_NOT_READY` |
| `ChatSessionLimitReachedError` | `409` | `client` | `error`, `maxSessions` (optional), `sessions` (optional), `requestId` (optional) | Concurrent session cap race on `ProductConnectionChat` |
| `PayloadTooLargeError` | `413` | `client` | `error`, `requestId` (optional) | JSON body over 32 KB or file upload over 5 MiB |
| `UnsupportedMediaTypeError` | `415` | `client` | `error`, `requestId` (optional) | File magic bytes / ZIP / UTF-8 check rejected |
| `TooManyRequestsError` | `429` | `client` | `error`, `retryAt` (optional), `requestId` (optional) | Per-member/IP rate limit, upstream AI rate limit, or attachment allowance |
| `InternalServerError` | `500` | `server` | `error`, `requestId` (optional) | Unexpected server error |
| `ServiceUnavailableError` | `503` | `server` | `error`, `requestId` (optional) | Feature unconfigured or upstream storage/AI/AWS temporarily unavailable |

### Member & Public Error Codes Reference

| HTTP Status | `error` Code | Routes / Meaning |
|---|---|---|
| `400` | `INVALID_CONTEXTUAL_CHAT_REQUEST` | `ProductConnectionChat` body failed validation (missing/oversized `message`, invalid `ephemeralMessageContext` such as no certificates, more than 8 or one that is not a compact JWS, `attachmentCertificates` without `matchId` and `attachmentIds`, more than 3 or not compact JWS, invalid UUIDs). |
| `400` | `ATTACHMENT_NOT_USABLE` | Attachment `FAILED`, already consumed in a saved session, or belongs to a different `matchId`. |
| `400` | `INVALID_ATTACHMENT_REQUEST` | Missing `Content-Type` / `X-Attachment-Name`, empty body, or a match-chat upload with only one of `X-Attachment-Match-Id` and `X-Attachment-Message-Id` (or a malformed one). |
| `400` | `ATTACHMENT_HASH_MISMATCH` | `ProductConnectionChat`: the certified item for a match-chat file's message holds no file, or its `attachment.sha256` is not the SHA-256 of the uploaded bytes (upload the original bytes). |
| `400` | `INVALID_PRO_REQUEST` | Missing UUID `Idempotency-Key`, invalid `billingPeriod`, invalid `paymentToken`, or non-boolean `autoRenew`. |
| `401` | `AUTH_REQUIRED` | Missing `Authorization: Bearer <token>` header. |
| `401` | `INVALID_ACCESS_TOKEN` | Token failed signature, issuer, audience, expiry, or `sub` validation. |
| `402` | `MESSAGE_LIMIT_REACHED` | Free plan's 10 messages per UTC day are spent (`remainingMessages: 0`). |
| `402` | `PAYMENT_DECLINED` | Payment provider declined the Pro purchase charge. |
| `403` | `CHAT_SESSION_NOT_INCLUDED_IN_TIER` | Member's plan has no enabled session policy for creating/continuing/reading sessions. |
| `403` | `MESSAGE_CONTEXT_NOT_ALLOWED` | Match policy has `messageHistoryAllowed: false`, or trying to send match-sent file when history is disabled. |
| `403` | `MESSAGE_CERTIFICATE_INVALID` | A message certificate was refused: bad signature, unknown key, not `ES256`, wrong audience or purpose, issued for another member or match, expired, more than 30 unique messages, one twice in a list or differently in both lists, a malformed item, or a match-chat file in `attachmentIds` without a certified item for its message. Certify again once, then show an error. |
| `403` | `PRO_REQUIRED` | Uploading attachments or sending `attachmentIds` requires Mr OneHook Pro. |
| `404` | `ENDPOINT_NOT_FOUND` | Feature flag (`CONTEXTUAL_AI_ENABLED` or `MR_ONEHOOK_PRO_ENABLED`) is off, or unknown path. |
| `404` | `MATCH_NOT_AVAILABLE` | Match does not exist, is no longer active, or caller is not a participant. |
| `404` | `CHAT_SESSION_NOT_FOUND` | Session does not exist, belongs to another member, expired, or its match is no longer visible. |
| `404` | `ATTACHMENT_NOT_FOUND` | Attachment does not exist, belongs to another member, expired, or content requested for a `match_chat` file. |
| `404` | `PRO_SUBSCRIPTION_NOT_FOUND` | No active/grace Pro subscription exists when updating auto-renew. |
| `409` | `ATTACHMENT_NOT_READY` | Attachment is still `PROCESSING`; poll `GetChatAttachment` until `READY`. |
| `409` | `CHAT_SESSION_LIMIT_REACHED` | Concurrent request filled the session cap right before save; safe to retry. |
| `409` | `PRO_INCLUDED_IN_MEMBERSHIP` | Member's OneHook membership (e.g. Infinity) already includes Pro; nothing is charged. |
| `409` | `PRO_ALREADY_ACTIVE` | Member already has an active/grace Pro subscription or scheduled continuation. |
| `409` | `PRO_PURCHASE_IN_PROGRESS` | Another purchase is currently `PENDING` for this member. |
| `409` | `PRO_PAUSED_FOR_MEMBERSHIP` | Subscription auto-renew cannot be toggled while paused for an active Pro-including membership. |
| `409` | `MEMBERSHIP_NOT_ENDING` | `ContinueMrOneHookProAfterMembership` called when membership does not include Pro or has no scheduled end date. |
| `409` | `CONTINUATION_ALREADY_STARTED` | `CancelMrOneHookProContinuation` called after first charge occurred (use `UpdateMrOneHookProAutoRenew` instead). |
| `413` | `PAYLOAD_TOO_LARGE` | JSON request body exceeded 32 KB. |
| `413` | `ATTACHMENT_TOO_LARGE` | Attachment upload exceeded 5 MiB (`5_242_880` bytes). |
| `415` | `UNSUPPORTED_ATTACHMENT_TYPE` | File bytes did not match a supported image, document, UTF-8 text, audio, or video format. |
| `429` | `RATE_LIMITED` | Exceeded 20 req/min across member routes (or 60 req/min on `GetChatAttachment`). |
| `429` | `AI_RATE_LIMITED` | Upstream Azure OpenAI deployment rate-limited the request. |
| `429` | `ATTACHMENT_PROCESSING_UNAVAILABLE` | Monthly attachment processing budget or burst limit reached (`retryAt` indicates reset time); text chat still works. |
| `503` | `CONTEXT_NOT_CONFIGURED` | Member feature enabled but required server environment variables are missing. |
| `503` | `CHAT_SESSION_STORAGE_NOT_CONFIGURED` | Session persistence requested while session storage is disabled/unconfigured. |
| `503` | `CHAT_SESSION_STORAGE_TEMPORARILY_UNAVAILABLE` | Session Blob store read/write failed temporarily. |
| `503` | `CHAT_TEMPORARILY_UNAVAILABLE` | Quota table or Pro store temporarily unavailable (Free plan fails closed, never falls back to unlimited). |
| `503` | `CONTEXT_TEMPORARILY_UNAVAILABLE` | Upstream AWS State AI-context call or Azure OpenAI chat completion failed. |
| `503` | `ATTACHMENTS_NOT_CONFIGURED` | Attachment feature or required AI reader (e.g. Document Intelligence / transcription) is not configured. |
| `503` | `ATTACHMENTS_TEMPORARILY_UNAVAILABLE` | Attachment storage or usage ledger temporarily unavailable. |
| `503` | `PAYMENTS_NOT_CONFIGURED` | Payment provider not configured for Pro purchases/continuations. |
| `503` | `PRO_TEMPORARILY_UNAVAILABLE` | Pro store, payment provider, or State membership directory temporarily unavailable. |

*(Public route `POST /api/public/product-chat` returns human-readable messages in `error`, such as `"Invalid messages array."`, `"Bot detected."`, `"Too many requests, slow down."`, `"The request was rejected by the AI model..."`, `"The AI is currently handling too many requests..."`, `"The AI service is temporarily unavailable."`.)*

---

## Package Exports, Route Manifest & Native Assets

Every subpath exported in `package.json`:

| Subpath | Import / Purpose | Exports / Format |
|---|---|---|
| `.` (`onehook-mr-onehook-client`) | Main JS/TS SDK client, commands, models, enums, errors | CJS (`dist-cjs/index.js`), ESM (`dist-es/index.js`), Types (`dist-types/index.d.ts`) |
| `./manifest` (`onehook-mr-onehook-client/manifest`) | Typed HTTP route & auth manifest | `API_OPERATIONS`, `ApiOperation`, `ApiAuth` |
| `./manifest/api-manifest.json` | Machine-readable JSON manifest (`{ operations: [...] }`) | JSON |
| `./manifest/Manifest.swift` | iOS route manifest (`ApiManifest.mrOneHookOperations`) | Swift source |
| `./manifest/Manifest.kt` | Android route manifest (`club.onehook.telemetry.MrOneHookApiManifest`) | Kotlin source |
| `./openapi/*` (`onehook-mr-onehook-client/openapi/MrOneHookService.openapi.json`) | OpenAPI 3.0.2 specification for `MrOneHookService` | JSON |
| `./package.json` | Package metadata | JSON |

```ts
import {
  API_OPERATIONS,
  type ApiAuth,
  type ApiOperation,
} from "onehook-mr-onehook-client/manifest";

function requiresCognitoToken(operationId: string): boolean {
  const entry: ApiOperation | undefined = API_OPERATIONS.find(
    (op) => op.operationId === operationId,
  );
  const auth: ApiAuth = entry?.auth ?? "cognito";
  return auth === "cognito";
}
```

---

## API Operations Reference

### Overview Table

| Operation ID | Method | Path | Auth | Success | Command / Method |
|---|---|---|---|---|---|
| `GetHealth` | `GET` | `/health` | `none` | `200` | `GetHealthCommand` / `getHealth` |
| `PublicProductChat` | `POST` | `/api/public/product-chat` | `none` | `200` | `PublicProductChatCommand` / `publicProductChat` |
| `ProductConnectionChat` | `POST` | `/api/member/product-connection-chat` | `cognito` | `200` | `ProductConnectionChatCommand` / `productConnectionChat` |
| `ReviewChatFeedback` | `POST` | `/api/admin/mr-onehook/feedback` | `cognito` | `200` | `ReviewChatFeedbackCommand` / `reviewChatFeedback` |
| `SubmitRecommendationEvents` | `POST` | `/api/member/product-connection-chat/recommendation-events` | `cognito` | `200` | `SubmitRecommendationEventsCommand` / `submitRecommendationEvents` |
| `SubmitChatFeedback` | `POST` | `/api/member/product-connection-chat/feedback` | `cognito` | `200` | `SubmitChatFeedbackCommand` / `submitChatFeedback` |
| `ListChatSessions` | `GET` | `/api/member/product-connection-chat/sessions` | `cognito` | `200` | `ListChatSessionsCommand` / `listChatSessions` |
| `GetChatSession` | `GET` | `/api/member/product-connection-chat/sessions/{sessionId}` | `cognito` | `200` | `GetChatSessionCommand` / `getChatSession` |
| `DeleteChatSession` | `DELETE` | `/api/member/product-connection-chat/sessions/{sessionId}` | `cognito` | `204` | `DeleteChatSessionCommand` / `deleteChatSession` |
| `UploadChatAttachment` | `POST` | `/api/member/product-connection-chat/attachments` | `cognito` | `202` | `UploadChatAttachmentCommand` / `uploadChatAttachment` |
| `GetChatAttachment` | `GET` | `/api/member/product-connection-chat/attachments/{attachmentId}` | `cognito` | `200` | `GetChatAttachmentCommand` / `getChatAttachment` |
| `GetChatAttachmentContent` | `GET` | `/api/member/product-connection-chat/attachments/{attachmentId}/content` | `cognito` | `200` | `GetChatAttachmentContentCommand` / `getChatAttachmentContent` |
| `GetMrOneHookPro` | `GET` | `/api/member/mr-onehook-pro` | `cognito` | `200` | `GetMrOneHookProCommand` / `getMrOneHookPro` |
| `PurchaseMrOneHookPro` | `POST` | `/api/member/mr-onehook-pro/subscription` | `cognito` | `200` | `PurchaseMrOneHookProCommand` / `purchaseMrOneHookPro` |
| `UpdateMrOneHookProAutoRenew` | `PUT` | `/api/member/mr-onehook-pro/subscription/auto-renew` | `cognito` | `200` | `UpdateMrOneHookProAutoRenewCommand` / `updateMrOneHookProAutoRenew` |
| `ContinueMrOneHookProAfterMembership` | `PUT` | `/api/member/mr-onehook-pro/continuation` | `cognito` | `200` | `ContinueMrOneHookProAfterMembershipCommand` / `continueMrOneHookProAfterMembership` |
| `CancelMrOneHookProContinuation` | `DELETE` | `/api/member/mr-onehook-pro/continuation` | `cognito` | `204` | `CancelMrOneHookProContinuationCommand` / `cancelMrOneHookProContinuation` |
| `DismissMrOneHookProNotice` | `DELETE` | `/api/member/mr-onehook-pro/notices/{noticeId}` | `cognito` | `204` | `DismissMrOneHookProNoticeCommand` / `dismissMrOneHookProNotice` |

---

### `GetHealth`

Liveness probe (App Service health check).

- **HTTP:** `GET /health` · **Auth:** `none` · **Success:** `200`
- **Command:** `GetHealthCommand`
- **Aggregated method:** `client.getHealth(args?, options?)`
- **Input:** `GetHealthCommandInput` (`{}`)
- **Output:** `GetHealthCommandOutput` (`HealthResponse` & `__MetadataBearer`) — `{ status: "ok", timestamp: string }`
- **Errors:** `PayloadTooLargeError` (`413`), `InternalServerError` (`500`)

---

### `PublicProductChat`

Anonymous mascot chat on the public site. Rate-limited at 10 requests/minute per IP. Cannot access private user/match context or attachments.

- **HTTP:** `POST /api/public/product-chat` · **Auth:** `none` · **Success:** `200`
- **Command:** `PublicProductChatCommand`
- **Aggregated method:** `client.publicProductChat(args, options?)`
- **Input:** `PublicProductChatCommandInput` (`PublicProductChatRequest`) — `messages`, optional `userDemographics`, optional `honeypot` (must be absent or empty; non-empty returns `403`).
- **Output:** `PublicProductChatCommandOutput` (`PublicProductChatResponse` & `__MetadataBearer`) — `reply`, `mood`.
- **Errors:** `BadRequestError` (`400`), `ForbiddenError` (`403`), `PayloadTooLargeError` (`413`), `TooManyRequestsError` (`429`), `InternalServerError` (`500`), `ServiceUnavailableError` (`503`)

---

### `ProductConnectionChat`

Send a personal turn for product help, planning, support or matching without `matchId`. Supply `matchId` for help with an authorized connection. Supports match messages as Chat message certificates (`ephemeralMessageContext`), follow-up search answers (`contextRequestId`), saved sessions (`sessionOptions`), and Pro attachments (`attachmentIds`).

- **HTTP:** `POST /api/member/product-connection-chat` · **Auth:** `cognito` · **Success:** `200`
- **Command:** `ProductConnectionChatCommand`
- **Aggregated method:** `client.productConnectionChat(args, options?)`
- **Input:** `ProductConnectionChatCommandInput` (`ProductConnectionChatRequest`) — `message` (required; may be `""` when `attachmentIds` is non-empty), optional `idempotencyKey` (`Idempotency-Key` header), `matchId`, `contextOptions`, `ephemeralMessageContext`, `contextRequestId`, `sessionOptions`, `attachmentIds` (up to 3), `attachmentCertificates` (up to 3, binding match-chat files).
- **Output:** `ProductConnectionChatCommandOutput` (`ProductConnectionChatResponse` & `__MetadataBearer`) — `reply`, `mood`, `contextUsed`, `requestId`, optional `needsMoreContext`, `contextRequest`, `remainingMessages`, `matchSuggestion`, `session`, `evictedSessionIds`, `plan`, `nextStep` and `feedbackToken`.
- **Errors:** `BadRequestError` (`400`: `INVALID_CONTEXTUAL_CHAT_REQUEST`, `ATTACHMENT_NOT_USABLE`, `ATTACHMENT_HASH_MISMATCH`), `UnauthorizedError` (`401`: `AUTH_REQUIRED`, `INVALID_ACCESS_TOKEN`), `MessageLimitReachedError` (`402`: `MESSAGE_LIMIT_REACHED`), `ForbiddenError` (`403`: `CHAT_SESSION_NOT_INCLUDED_IN_TIER`, `MESSAGE_CONTEXT_NOT_ALLOWED`, `PRO_REQUIRED`, `MESSAGE_CERTIFICATE_INVALID`), `NotFoundError` (`404`: `MATCH_NOT_AVAILABLE`, `CHAT_SESSION_NOT_FOUND`, `ATTACHMENT_NOT_FOUND`, `ENDPOINT_NOT_FOUND`), `ChatSessionLimitReachedError` (`409`: `CHAT_SESSION_LIMIT_REACHED`), `ConflictError` (`409`: `ATTACHMENT_NOT_READY`), `PayloadTooLargeError` (`413`), `TooManyRequestsError` (`429`: `RATE_LIMITED`, `AI_RATE_LIMITED`), `InternalServerError` (`500`), `ServiceUnavailableError` (`503`: `CONTEXT_NOT_CONFIGURED`, `CHAT_SESSION_STORAGE_NOT_CONFIGURED`, `CHAT_TEMPORARILY_UNAVAILABLE`, `CONTEXT_TEMPORARILY_UNAVAILABLE`, `ATTACHMENTS_NOT_CONFIGURED`)

---

### `ReviewChatFeedback`

List open gamma tickets with a separate portal super-admin client. Member credentials are refused. Use the current opaque handle for a manual resolution or a permitted investigation resume. Refresh the list after a revision conflict. For automated fixes, leave resolution to the worker after the deployed gamma replay passes.

- **HTTP:** `POST /api/admin/mr-onehook/feedback` · **Auth:** `cognito` · **Success:** `200`
- **Command:** `ReviewChatFeedbackCommand`
- **Aggregated method:** `client.reviewChatFeedback(args, options?)`
- **Input:** `ReviewChatFeedbackCommandInput` (`ReviewChatFeedbackRequest`) — optional `cursor`, `resolve`, `reason`, `resume`, `focus`, `expectation`
- **Output:** `ReviewChatFeedbackCommandOutput` (`ReviewChatFeedbackResponse` & `__MetadataBearer`) — `tickets`, optional `cursor`
- **Errors:** `BadRequestError` (`400`), `UnauthorizedError` (`401`), `ForbiddenError` (`403`), `NotFoundError` (`404`), `ConflictError` (`409`), `PayloadTooLargeError` (`413`), `InternalServerError` (`500`), `ServiceUnavailableError` (`503`)

---

### `SubmitRecommendationEvents`

Send 1–15 opaque receipts suffixed with .open, .dwell or .skip immediately. Persist before sending and retry until acknowledged or expired. A duplicate, weaker, expired or unknown reaction or disabled learning can produce zero changes. Only the strongest action per receipt contributes. No chat quota is consumed.

- **HTTP:** `POST /api/member/product-connection-chat/recommendation-events` · **Auth:** `cognito` · **Success:** `200`
- **Command:** `SubmitRecommendationEventsCommand`
- **Aggregated method:** `client.submitRecommendationEvents(args, options?)`
- **Input:** `SubmitRecommendationEventsCommandInput` (`SubmitRecommendationEventsRequest`) — `events`
- **Output:** `SubmitRecommendationEventsCommandOutput` (`SubmitRecommendationEventsResponse` & `__MetadataBearer`) — `acknowledged`, `applied`
- **Errors:** `BadRequestError`, `UnauthorizedError`, `NotFoundError`, `TooManyRequestsError`, `ServiceUnavailableError`, `PayloadTooLargeError`, `InternalServerError`.

### `SubmitChatFeedback`

The first choice is final. A member may add one explanation to that choice before the server deadline, five minutes after the first vote. When the editor is active with a recent nonblank edit in the final ten seconds, send the same vote with `extend: true` and omit `detail`. The server accepts this only in the last 30 seconds and adds exactly two minutes to the original deadline once. Use the returned `explainUntil` and `extensionUsed` across devices. Never send drafts. Review waits for the explanation or deadline. HTTP 409 returns `FEEDBACK_VOTE_LOCKED` for any second vote, `FEEDBACK_DETAIL_LOCKED` for an existing note, `FEEDBACK_WINDOW_EXPIRED` at or beyond the deadline, `FEEDBACK_EXTENSION_TOO_EARLY` or `FEEDBACK_EXTENSION_USED` for a refused extension, and `FEEDBACK_VOTE_REQUIRED` for a missing vote. Read the current rating from this error or request it with the original choice and `statusOnly: true` without sending a note or extension. Hide editing at expiry even if a request is pending. Restore the saved selection from `rating` on the assistant turn. Show the retention notice before rating. A negative rating retains its eligible evidence through chat deletion until resolution. A positive rating does not create a review ticket. Never log the token or note.

- **HTTP:** `POST /api/member/product-connection-chat/feedback` · **Auth:** `cognito` · **Success:** `200`
- **Command:** `SubmitChatFeedbackCommand`
- **Aggregated method:** `client.submitChatFeedback(args, options?)`
- **Input:** `SubmitChatFeedbackCommandInput` (`SubmitChatFeedbackRequest`) — `feedbackToken`, `helpful`, optional `detail`, `extend`, `statusOnly`
- **Output:** `SubmitChatFeedbackCommandOutput` (`SubmitChatFeedbackResponse` & `__MetadataBearer`) — `accepted`, `reviewed`, `rating`
- **Errors:** `FeedbackConflictError` (`409`), `BadRequestError` (`400`), `UnauthorizedError` (`401`), `NotFoundError` (`404`), `PayloadTooLargeError` (`413`), `TooManyRequestsError` (`429`), `InternalServerError` (`500`), `ServiceUnavailableError` (`503`)

---

### `ListChatSessions`

Lists the member's non-expired saved chat sessions, newest first (metadata and `scope` only; no message content or raw `matchId`).

- **HTTP:** `GET /api/member/product-connection-chat/sessions` · **Auth:** `cognito` · **Success:** `200`
- **Command:** `ListChatSessionsCommand`
- **Aggregated method:** `client.listChatSessions(args?, options?)`
- **Input:** `ListChatSessionsCommandInput` (`{}`)
- **Output:** `ListChatSessionsCommandOutput` (`ListChatSessionsResponse` & `__MetadataBearer`) — `sessions` (`ChatSessionSummary[]`)
- **Errors:** `UnauthorizedError` (`401`), `NotFoundError` (`404`), `PayloadTooLargeError` (`413`), `TooManyRequestsError` (`429`), `InternalServerError` (`500`), `ServiceUnavailableError` (`503`: `CONTEXT_NOT_CONFIGURED`, `CHAT_SESSION_STORAGE_TEMPORARILY_UNAVAILABLE`)

---

### `GetChatSession`

Reads one saved session with its bounded message history (up to the plan's window). Connection sessions re-check active match authorization (`404 CHAT_SESSION_NOT_FOUND` if the match is no longer visible).

- **HTTP:** `GET /api/member/product-connection-chat/sessions/{sessionId}` · **Auth:** `cognito` · **Success:** `200`
- **Command:** `GetChatSessionCommand`
- **Aggregated method:** `client.getChatSession(args, options?)`
- **Input:** `GetChatSessionCommandInput` (`ChatSessionIdRequest`) — `sessionId` (UUID path parameter)
- **Output:** `GetChatSessionCommandOutput` (`GetChatSessionResponse` & `__MetadataBearer`) — `session` (`ChatSessionDetail`)
- **Errors:** `UnauthorizedError` (`401`), `ForbiddenError` (`403`: `CHAT_SESSION_NOT_INCLUDED_IN_TIER`), `NotFoundError` (`404`: `CHAT_SESSION_NOT_FOUND`, `ENDPOINT_NOT_FOUND`), `PayloadTooLargeError` (`413`), `TooManyRequestsError` (`429`), `InternalServerError` (`500`), `ServiceUnavailableError` (`503`: `CHAT_SESSION_STORAGE_NOT_CONFIGURED`, `CHAT_SESSION_STORAGE_TEMPORARILY_UNAVAILABLE`)

---

### `DeleteChatSession`

Deletes a saved session and any uploaded files stored with it. Idempotent: returns `204` even for an unknown UUID. Remains available after a plan downgrade.

- **HTTP:** `DELETE /api/member/product-connection-chat/sessions/{sessionId}` · **Auth:** `cognito` · **Success:** `204`
- **Command:** `DeleteChatSessionCommand`
- **Aggregated method:** `client.deleteChatSession(args, options?)`
- **Input:** `DeleteChatSessionCommandInput` (`ChatSessionIdRequest`) — `sessionId` (UUID path parameter)
- **Output:** `DeleteChatSessionCommandOutput` (`DeleteChatSessionResponse` & `__MetadataBearer`) — `{}`
- **Errors:** `UnauthorizedError` (`401`), `NotFoundError` (`404`: `CHAT_SESSION_NOT_FOUND`, `ENDPOINT_NOT_FOUND`), `PayloadTooLargeError` (`413`), `TooManyRequestsError` (`429`), `InternalServerError` (`500`), `ServiceUnavailableError` (`503`: `CONTEXT_NOT_CONFIGURED`, `CHAT_SESSION_STORAGE_TEMPORARILY_UNAVAILABLE`)

---

### `UploadChatAttachment`

Uploads one raw file (1 byte to 5 MiB) for background extraction (Mr OneHook Pro only). Returns `202` with `status: "PROCESSING"`; poll `GetChatAttachment` until `READY`, then pass `attachmentId` in `ProductConnectionChat`.

- **HTTP:** `POST /api/member/product-connection-chat/attachments` · **Auth:** `cognito` · **Success:** `202`
- **Command:** `UploadChatAttachmentCommand`
- **Aggregated method:** `client.uploadChatAttachment(args, options?)`
- **Input:** `UploadChatAttachmentCommandInput` (`UploadChatAttachmentCommandInputType` / `UploadChatAttachmentRequest`) — `contentType` (`Content-Type` header), `fileName` (`X-Attachment-Name` header, **must be percent-encoded UTF-8**, e.g. `encodeURIComponent(name)`), optional `matchId` (`X-Attachment-Match-Id`) and `messageId` (`X-Attachment-Message-Id`; both together, for a match-chat file), and `body` (`BlobPayloadInputTypes` such as `Uint8Array`, `Buffer`, `Blob`, `ArrayBuffer`, or `string`).
- **Output:** `UploadChatAttachmentCommandOutput` (`ChatAttachmentResponse` & `__MetadataBearer`) — `attachment` (`ChatAttachment`)
- **Errors:** `BadRequestError` (`400`: `INVALID_ATTACHMENT_REQUEST`), `UnauthorizedError` (`401`), `ForbiddenError` (`403`: `PRO_REQUIRED`), `NotFoundError` (`404`: `MATCH_NOT_AVAILABLE`, `ENDPOINT_NOT_FOUND`), `PayloadTooLargeError` (`413`: `ATTACHMENT_TOO_LARGE`), `UnsupportedMediaTypeError` (`415`: `UNSUPPORTED_ATTACHMENT_TYPE`), `TooManyRequestsError` (`429`: `RATE_LIMITED`, `ATTACHMENT_PROCESSING_UNAVAILABLE` with `retryAt`), `InternalServerError` (`500`), `ServiceUnavailableError` (`503`: `ATTACHMENTS_NOT_CONFIGURED`, `ATTACHMENTS_TEMPORARILY_UNAVAILABLE`, `CONTEXT_TEMPORARILY_UNAVAILABLE`)

---

### `GetChatAttachment`

Returns one of the member's attachments and its processing status (`PROCESSING`, `READY`, or `FAILED`). Uses a dedicated 60 req/min rate limit so polling does not consume the chat rate limit.

- **HTTP:** `GET /api/member/product-connection-chat/attachments/{attachmentId}` · **Auth:** `cognito` · **Success:** `200`
- **Command:** `GetChatAttachmentCommand`
- **Aggregated method:** `client.getChatAttachment(args, options?)`
- **Input:** `GetChatAttachmentCommandInput` (`ChatAttachmentIdRequest`) — `attachmentId` (UUID path parameter)
- **Output:** `GetChatAttachmentCommandOutput` (`ChatAttachmentResponse` & `__MetadataBearer`) — `attachment` (`ChatAttachment`)
- **Errors:** `UnauthorizedError` (`401`), `NotFoundError` (`404`: `ATTACHMENT_NOT_FOUND`, `ENDPOINT_NOT_FOUND`), `PayloadTooLargeError` (`413`), `TooManyRequestsError` (`429`: `RATE_LIMITED`), `InternalServerError` (`500`), `ServiceUnavailableError` (`503`: `ATTACHMENTS_NOT_CONFIGURED`, `ATTACHMENTS_TEMPORARILY_UNAVAILABLE`)

---

### `GetChatAttachmentContent`

Downloads the raw bytes of one of the member's own uploaded files (for rendering inside a reopened session). Match-chat files are never stored and return `404 ATTACHMENT_NOT_FOUND`. Served with `X-Content-Type-Options: nosniff`.

- **HTTP:** `GET /api/member/product-connection-chat/attachments/{attachmentId}/content` · **Auth:** `cognito` · **Success:** `200`
- **Command:** `GetChatAttachmentContentCommand`
- **Aggregated method:** `client.getChatAttachmentContent(args, options?)`
- **Input:** `GetChatAttachmentContentCommandInput` (`ChatAttachmentIdRequest`) — `attachmentId` (UUID path parameter)
- **Output:** `GetChatAttachmentContentCommandOutput` (`GetChatAttachmentContentCommandOutputType` / `GetChatAttachmentContentResponse` & `__MetadataBearer`) — `contentType` (`Content-Type` header), `contentDisposition` (`Content-Disposition` header), `body` (`Uint8ArrayBlobAdapter`, extending `Uint8Array` with `.transformToString(encoding?)`)
- **Errors:** `UnauthorizedError` (`401`), `NotFoundError` (`404`: `ATTACHMENT_NOT_FOUND`, `ENDPOINT_NOT_FOUND`), `PayloadTooLargeError` (`413`), `TooManyRequestsError` (`429`), `InternalServerError` (`500`), `ServiceUnavailableError` (`503`: `ATTACHMENTS_NOT_CONFIGURED`, `ATTACHMENTS_TEMPORARILY_UNAVAILABLE`)

---

### `GetMrOneHookPro`

Returns the member's current Mr OneHook plan, Pro subscription state, available offers, plan limits, monthly attachment allowance usage (when Pro), and up to 20 unread notices (newest first).

- **HTTP:** `GET /api/member/mr-onehook-pro` · **Auth:** `cognito` · **Success:** `200`
- **Command:** `GetMrOneHookProCommand`
- **Aggregated method:** `client.getMrOneHookPro(args?, options?)`
- **Input:** `GetMrOneHookProCommandInput` (`{}`)
- **Output:** `GetMrOneHookProCommandOutput` (`MrOneHookProStatus` & `__MetadataBearer`)
- **Errors:** `UnauthorizedError` (`401`), `NotFoundError` (`404`), `PayloadTooLargeError` (`413`), `TooManyRequestsError` (`429`), `InternalServerError` (`500`), `ServiceUnavailableError` (`503`: `PRO_TEMPORARILY_UNAVAILABLE`)

---

### `PurchaseMrOneHookPro`

Purchases a Mr OneHook Pro subscription (`MONTHLY` or `YEARLY`). Requires a UUID `idempotencyKey` (`Idempotency-Key` header) so retries return the same outcome without double-charging.

- **HTTP:** `POST /api/member/mr-onehook-pro/subscription` · **Auth:** `cognito` · **Success:** `200`
- **Command:** `PurchaseMrOneHookProCommand`
- **Aggregated method:** `client.purchaseMrOneHookPro(args, options?)`
- **Input:** `PurchaseMrOneHookProCommandInput` (`PurchaseMrOneHookProRequest`) — `idempotencyKey` (required UUID), `billingPeriod` (`"MONTHLY"` | `"YEARLY"`), optional `paymentToken`
- **Output:** `PurchaseMrOneHookProCommandOutput` (`MrOneHookProStatus` & `__MetadataBearer`)
- **Errors:** `BadRequestError` (`400`: `INVALID_PRO_REQUEST`), `UnauthorizedError` (`401`), `PaymentDeclinedError` (`402`: `PAYMENT_DECLINED`), `NotFoundError` (`404`), `ConflictError` (`409`: `PRO_INCLUDED_IN_MEMBERSHIP`, `PRO_ALREADY_ACTIVE`, `PRO_PURCHASE_IN_PROGRESS`), `PayloadTooLargeError` (`413`), `TooManyRequestsError` (`429`), `InternalServerError` (`500`), `ServiceUnavailableError` (`503`: `PAYMENTS_NOT_CONFIGURED`, `PRO_TEMPORARILY_UNAVAILABLE`)

---

### `UpdateMrOneHookProAutoRenew`

Turns auto-renewal off (Pro continues until `currentPeriodEnd`) or back on for the member's standalone Pro subscription.

- **HTTP:** `PUT /api/member/mr-onehook-pro/subscription/auto-renew` · **Auth:** `cognito` · **Success:** `200`
- **Command:** `UpdateMrOneHookProAutoRenewCommand`
- **Aggregated method:** `client.updateMrOneHookProAutoRenew(args, options?)`
- **Input:** `UpdateMrOneHookProAutoRenewCommandInput` (`UpdateMrOneHookProAutoRenewRequest`) — `autoRenew` (`boolean`)
- **Output:** `UpdateMrOneHookProAutoRenewCommandOutput` (`MrOneHookProStatus` & `__MetadataBearer`)
- **Errors:** `BadRequestError` (`400`: `INVALID_PRO_REQUEST`), `UnauthorizedError` (`401`), `NotFoundError` (`404`: `PRO_SUBSCRIPTION_NOT_FOUND`, `ENDPOINT_NOT_FOUND`), `ConflictError` (`409`: `PRO_PAUSED_FOR_MEMBERSHIP`, `PRO_PURCHASE_IN_PROGRESS`), `PayloadTooLargeError` (`413`), `TooManyRequestsError` (`429`), `InternalServerError` (`500`), `ServiceUnavailableError` (`503`: `PRO_TEMPORARILY_UNAVAILABLE`)

---

### `ContinueMrOneHookProAfterMembership`

Schedules "Keep Mr OneHook Pro" while cancelling a OneHook membership that includes Pro. Nothing is charged immediately; the first charge occurs when the membership's paid period ends (determined authoritatively from State). Requires a UUID `idempotencyKey`.

- **HTTP:** `PUT /api/member/mr-onehook-pro/continuation` · **Auth:** `cognito` · **Success:** `200`
- **Command:** `ContinueMrOneHookProAfterMembershipCommand`
- **Aggregated method:** `client.continueMrOneHookProAfterMembership(args, options?)`
- **Input:** `ContinueMrOneHookProAfterMembershipCommandInput` (`ContinueMrOneHookProRequest`) — `idempotencyKey` (`Idempotency-Key` header, required UUID), `billingPeriod` (`"MONTHLY"` | `"YEARLY"`), optional `paymentToken`
- **Output:** `ContinueMrOneHookProAfterMembershipCommandOutput` (`MrOneHookProStatus` & `__MetadataBearer`)
- **Errors:** `BadRequestError` (`400`: `INVALID_PRO_REQUEST`), `UnauthorizedError` (`401`), `NotFoundError` (`404`), `ConflictError` (`409`: `MEMBERSHIP_NOT_ENDING`, `PRO_ALREADY_ACTIVE`), `PayloadTooLargeError` (`413`), `TooManyRequestsError` (`429`), `InternalServerError` (`500`), `ServiceUnavailableError` (`503`: `PAYMENTS_NOT_CONFIGURED`, `PRO_TEMPORARILY_UNAVAILABLE`)

---

### `CancelMrOneHookProContinuation`

Withdraws a scheduled "Keep Mr OneHook Pro" continuation before its first charge. Idempotent (`204` even when none is scheduled).

- **HTTP:** `DELETE /api/member/mr-onehook-pro/continuation` · **Auth:** `cognito` · **Success:** `204`
- **Command:** `CancelMrOneHookProContinuationCommand`
- **Aggregated method:** `client.cancelMrOneHookProContinuation(args?, options?)`
- **Input:** `CancelMrOneHookProContinuationCommandInput` (`{}`)
- **Output:** `CancelMrOneHookProContinuationCommandOutput` (`CancelMrOneHookProContinuationResponse` & `__MetadataBearer`) — `{}`
- **Errors:** `UnauthorizedError` (`401`), `NotFoundError` (`404`), `ConflictError` (`409`: `CONTINUATION_ALREADY_STARTED`), `PayloadTooLargeError` (`413`), `TooManyRequestsError` (`429`), `InternalServerError` (`500`), `ServiceUnavailableError` (`503`: `PRO_TEMPORARILY_UNAVAILABLE`)

---

### `DismissMrOneHookProNotice`

Dismisses one notice from `MrOneHookProStatus.notices`. Idempotent: returns `204` even for an unknown notice ID.

- **HTTP:** `DELETE /api/member/mr-onehook-pro/notices/{noticeId}` · **Auth:** `cognito` · **Success:** `204`
- **Command:** `DismissMrOneHookProNoticeCommand`
- **Aggregated method:** `client.dismissMrOneHookProNotice(args, options?)`
- **Input:** `DismissMrOneHookProNoticeCommandInput` (`MrOneHookProNoticeIdRequest`) — `noticeId` (path parameter)
- **Output:** `DismissMrOneHookProNoticeCommandOutput` (`DismissMrOneHookProNoticeResponse` & `__MetadataBearer`) — `{}`
- **Errors:** `UnauthorizedError` (`401`), `NotFoundError` (`404`), `PayloadTooLargeError` (`413`), `TooManyRequestsError` (`429`), `InternalServerError` (`500`), `ServiceUnavailableError` (`503`: `PRO_TEMPORARILY_UNAVAILABLE`)

---

## Client & Protocol Types Reference

These TypeScript symbols are exported from the package root (`onehook-mr-onehook-client`) and `./manifest` (`onehook-mr-onehook-client/manifest`) for client configuration, extensions, and command typing:

- **Clients & Base Classes:** `MrOneHookService`, `MrOneHookServiceClient`, `__Client`, `$Command`, `__MetadataBearer`
- **Configuration & Extension Types:**
  - `MrOneHookServiceClientConfig` / `MrOneHookServiceClientConfigType` — constructor options accepted by `MrOneHookService` and `MrOneHookServiceClient` (`endpoint`, `token`, `requestHandler`, `maxAttempts`, `retryMode`, `logger`, `extensions`, `defaultsMode`, `profile`, `disableHostPrefix`, `tls`, `useDualstackEndpoint`, `retryStrategy`, `customUserAgent`, `userAgentAppId`, `httpAuthSchemes`, `httpAuthSchemeProvider`, `cacheMiddleware`, `protocol`, `protocolSettings`, `apiVersion`, plus Smithy runtime internals).
  - `MrOneHookServiceClientResolvedConfig` / `MrOneHookServiceClientResolvedConfigType` — normalized config stored on `client.config`.
  - `ClientDefaults` — shared default client options interface.
  - `RuntimeExtension` — plugin extension interface (`{ configure(extensionConfiguration: MrOneHookServiceExtensionConfiguration): void }`).
  - `MrOneHookServiceExtensionConfiguration` — configuration builder passed to `RuntimeExtension.configure`.
- **Union Types:**
  - `ServiceInputTypes` — union of all 18 `*CommandInput` types.
  - `ServiceOutputTypes` — union of all 18 `*CommandOutput` types.
- **Command Type Helpers:**
  - `UploadChatAttachmentCommandInputType` — input type rewriting `UploadChatAttachmentRequest["body"]` to `BlobPayloadInputTypes`.
  - `GetChatAttachmentContentCommandOutputType` — output type rewriting `GetChatAttachmentContentResponse["body"]` to `Uint8ArrayBlobAdapter`.
- **Manifest Exports (`onehook-mr-onehook-client/manifest`):**
  - `API_OPERATIONS` — `readonly ApiOperation[]` sorted by `service`, `path`, `method`.
  - `ApiOperation` — `{ operationId: string; method: string; path: string; service: string; auth: ApiAuth }`.
  - `ApiAuth` — `'cognito' | 'none' | 'session'`.

---

## Models & Types Reference

#### `ApiOperation`

| Field | Type | Required | Description |
|---|---|---|---|
| `operationId` | `string` | Yes | Smithy operation identifier (e.g. `ProductConnectionChat`). |
| `method` | `string` | Yes | Uppercase HTTP method (`GET`, `POST`, `PUT`, `DELETE`). |
| `path` | `string` | Yes | HTTP path template (e.g. `/api/member/product-connection-chat`). |
| `service` | `string` | Yes | Service name (`"mr-onehook"`). |
| `auth` | `ApiAuth` | Yes | Auth mode (`"cognito"`, `"none"`, or `"session"`). |

#### `AttachmentUsage`

| Field | Type | Required | Description |
|---|---|---|---|
| `usedPercent` | `number` | Yes | Share (`0` to `100`) of this month's attachment processing allowance used. |
| `warning` | `boolean` | Yes | `true` once `usedPercent >= 80`. |
| `resetsAt` | `string` | Yes | ISO-8601 timestamp when the allowance resets (start of next UTC month). |

#### `CancelMrOneHookProContinuationResponse`

Empty response object `{}` returned on `204 No Content`.

#### `ChatAttachment`

| Field | Type | Required | Description |
|---|---|---|---|
| `attachmentId` | `string` | Yes | UUID of the attachment. |
| `name` | `string` | Yes | Decoded file name. |
| `kind` | `AttachmentKind` | Yes | Detected category (`image`, `document`, `text`, `audio`, `video`). |
| `mediaType` | `string` | Yes | MIME type detected from file bytes (e.g. `image/png`). |
| `sizeBytes` | `number` | Yes | Byte size of the upload. |
| `status` | `AttachmentStatus` | Yes | `PROCESSING`, `READY`, or `FAILED`. |
| `source` | `AttachmentSource` | Yes | `upload` or `match_chat`. |
| `sender` | `ExcerptSpeaker` | No | Not set by the upload: a match-chat file is unbound until a chat turn binds it with a certificate, and the certified sender is used for that turn only. |
| `createdAt` | `string` | Yes | ISO-8601 creation timestamp. |
| `expiresAt` | `string` | Yes | ISO-8601 expiry timestamp (unsent uploads and match-chat files expire after 24 hours). |
| `failureReason` | `AttachmentFailureReason` | No | Present when `status === "FAILED"`. |

#### `ChatAttachmentIdRequest`

| Field | Type | Required | Description |
|---|---|---|---|
| `attachmentId` | `string` | Yes | UUID of the attachment. |

#### `ChatAttachmentRef`

| Field | Type | Required | Description |
|---|---|---|---|
| `attachmentId` | `string` | No | UUID of the saved upload. Absent for `match_chat` files (never persisted). |
| `name` | `string` | Yes | File name. |
| `kind` | `AttachmentKind` | Yes | Detected attachment kind. |
| `sizeBytes` | `number` | No | Byte size (present for persisted uploads). |
| `source` | `AttachmentSource` | Yes | `upload` or `match_chat`. |

#### `ChatAttachmentResponse`

| Field | Type | Required | Description |
|---|---|---|---|
| `attachment` | `ChatAttachment` | Yes | Attachment metadata and current processing status. |

#### `ChatSessionDetail`

| Field | Type | Required | Description |
|---|---|---|---|
| `sessionId` | `string` | Yes | UUID of the saved session. |
| `scope` | `ChatSessionScope` | Yes | `product` or `connection`. |
| `matchId` | `string` | No | Present for `connection` sessions only. |
| `createdAt` | `string` | Yes | ISO-8601 creation timestamp. |
| `updatedAt` | `string` | Yes | ISO-8601 last activity timestamp. |
| `expiresAt` | `string` | Yes | ISO-8601 expiration timestamp. |
| `messageCount` | `number` | Yes | Number of messages returned in `messages` (within the plan's window). |
| `messages` | `ChatSessionMessage[]` | Yes | Chronological turns in the session. |

#### `ChatSessionIdRequest`

| Field | Type | Required | Description |
|---|---|---|---|
| `sessionId` | `string` | Yes | UUID of the saved chat session. |

#### `ChatRecommendation`

| Field | Type | Required | Description |
|---|---|---|---|
| `photoKey` | `string` | No | First matching picture. Request the THUMBNAIL size using the response’s view pass. |
| `userId` | `string` | Yes | Target of a read-only matching profile preview. |
| `displayName` | `string` | Yes | Name supplied by Matching. |
| `reason` | `string` | Yes | Grounded reason for this suggestion. |
| `difference` | `string` | No | Preferences this profile may fall outside. |
| `receipt` | `string` | Yes | Opaque reference for this card's interactions. |

#### `ChatNextStep`

| Field | Type | Required | Description |
|---|---|---|---|
| `profiles` | `ChatRecommendation[]` | No | At most five ephemeral cards. Show only in the current chat. |
| `viewPass` | `string` | No | Viewer-bound pass for opening a card before expiry. Never persist or log. |
| `kind` | `string` | Yes | Current task. Personal profile replies use `matches`. Ignore unknown actions. |
| `expiresAt` | `string` | Yes | ISO-8601 deadline. |
| `topics` | `string[]` | No | Member-reviewed interests. |
| `alternative` | `string[]` | No | A possible change awaiting clarification. |
| `browseOnly` | `boolean` | No | The active search should stay read-only while the member clarifies their interests. This hint never authorizes a write. |
| `code` | `string` | No | Single-use review code. Only submit on explicit member confirmation or cancellation. |
| `replies` | `string[]` | No | Suggested responses for the member to select. Never send automatically. |

#### `ChatSessionMessage`

| Field | Type | Required | Description |
|---|---|---|---|
| `feedbackToken` | `string` | No | Opaque receipt for this assistant reply. |
| `rating` | `ReplyRating` | No | This member’s saved rating. Disable the vote controls when present. |
| `nextStep` | `ChatNextStep` | No | Optional server-owned choices for the latest reply. Ignore stale or unknown choices. |
| `role` | `ChatSessionRole` | Yes | `user` or `assistant`. |
| `content` | `string` | Yes | Message text (1 to 16000 characters). |
| `createdAt` | `string` | Yes | ISO-8601 timestamp. |
| `mood` | `Mood` | No | Assistant turns only (absent on legacy turns saved before mood storage). |
| `attachments` | `ChatAttachmentRef[]` | No | Files sent with this `user` turn. |

#### `ChatSessionSummary`

| Field | Type | Required | Description |
|---|---|---|---|
| `sessionId` | `string` | Yes | UUID of the saved session. |
| `scope` | `ChatSessionScope` | Yes | `product` or `connection` (never reveals raw `matchId`). |
| `createdAt` | `string` | Yes | ISO-8601 creation timestamp. |
| `updatedAt` | `string` | Yes | ISO-8601 last activity timestamp. |
| `expiresAt` | `string` | Yes | ISO-8601 expiration timestamp. |
| `messageCount` | `number` | Yes | Number of stored messages in the session. |

#### `ContextDateRange`

| Field | Type | Required | Description |
|---|---|---|---|
| `from` | `string` | No | ISO-8601 lower bound (inclusive; at least one of `from` or `to` is set when present). |
| `to` | `string` | No | ISO-8601 upper bound (inclusive; not before `from`). |

#### `ContextOptions`

| Field | Type | Required | Description |
|---|---|---|---|
| `includeProfile` | `boolean` | No | Whether to include authorized profile context for `matchId`. Default `true`. |
| `includeMessageHistory` | `boolean` | No | Whether to allow/use `ephemeralMessageContext` for `matchId`. Default `true`. |

#### `ContextRequest`

| Field | Type | Required | Description |
|---|---|---|---|
| `searchTerms` | `string[]` | Yes | 1 to 8 terms (each 1 to 80 characters) to search locally. |
| `maxMessages` | `number` | Yes | Maximum messages requested (1 to `CONTEXT_REQUEST_MAX_MESSAGES`, default `8`). |
| `dateRange` | `ContextDateRange` | No | Optional ISO-8601 search window. |
| `requestId` | `string` | Yes | UUID of this turn; send back as `contextRequestId` on retry. |

#### `ContextUsed`

| Field | Type | Required | Description |
|---|---|---|---|
| `profile` | `boolean` | Yes | Whether authorized profile data was included. |
| `match` | `boolean` | Yes | Whether match policy/metadata was included. |
| `messageHistory` | `boolean` | Yes | Whether certified match messages were included. |
| `messageCount` | `number` | Yes | Number of certified messages included. |
| `chatSession` | `boolean` | Yes | Whether prior saved session turns were included. |
| `sessionMessageCount` | `number` | Yes | Number of prior session turns included. |
| `attachmentCount` | `number` | No | Number of attachments read for this turn. |

#### `ContinueMrOneHookProRequest`

| Field | Type | Required | Description |
|---|---|---|---|
| `idempotencyKey` | `string` | Yes | UUID sent as `Idempotency-Key` header. |
| `billingPeriod` | `ProBillingPeriod` | Yes | `MONTHLY` or `YEARLY`. |
| `paymentToken` | `string` | No | Payment provider proof (charged on `scheduledStartAt`, not immediately). |

#### `DeleteChatSessionResponse`

Empty response object `{}` returned on `204 No Content`.

#### `DismissMrOneHookProNoticeResponse`

Empty response object `{}` returned on `204 No Content`.

#### `EphemeralMessageContext`

| Field | Type | Required | Description |
|---|---|---|---|
| `certificates` | `string[]` | Yes | 1 to 8 Chat message certificates (compact JWS from `CertifyMessages` with `purpose: "mr_onehook"`), at most 30 messages in total and none twice. Mr OneHook verifies them and builds the excerpts from the certified sender, time and text (trimmed to 4,000 characters each and 12,000 in total). |
| `historyTruncated` | `boolean` | No | Indicates whether older local messages were omitted. |
| `userConfirmed` | `boolean` | No | Indicates whether the user explicitly reviewed/confirmed the messages. |

#### `GetChatAttachmentContentResponse`

| Field | Type | Required | Description |
|---|---|---|---|
| `contentType` | `string` | Yes | `Content-Type` header (detected MIME type of the file). |
| `contentDisposition` | `string` | Yes | `Content-Disposition` header (`attachment; filename=...`). |
| `body` | `Uint8Array` (`Uint8ArrayBlobAdapter` in SDK output) | Yes | Raw file bytes. |

#### `GetChatSessionResponse`

| Field | Type | Required | Description |
|---|---|---|---|
| `session` | `ChatSessionDetail` | Yes | Session details and messages. |

#### `HealthResponse`

| Field | Type | Required | Description |
|---|---|---|---|
| `status` | `string` | Yes | Always `"ok"`. |
| `timestamp` | `string` | Yes | ISO-8601 server timestamp. |

#### `ReviewChatFeedbackRequest`

| Field | Type | Required | Description |
|---|---|---|---|
| `cursor` | `string` | No | Continue a listing. |
| `resolve` | `string` | No | Current ticket handle for a manual closure request. |
| `reason` | `string` | No | Required with resolve. Use `verified_manually`, `duplicate`, `expected_behavior` or `withdrawn`. The legacy `acknowledged` value is reserved for praise. |
| `resume` | `string` | No | Current handle for a paused investigation. |
| `focus` | `string` | No | Required investigation area with resume. |
| `expectation` | `string` | No | Required behavioral check with resume. |

#### `ReviewChatFeedbackResponse`

| Field | Type | Required | Description |
|---|---|---|---|
| `tickets` | `FeedbackTicket[]` | Yes | Open tickets for OneHook admins. |
| `cursor` | `string` | No | Continue a listing. |

#### `FeedbackInvestigation`

| Field | Type | Required | Description |
|---|---|---|---|
| `phase` | `string` | Yes | Running, queued, paused or exhausted. |
| `reason` | `string` | Yes | Latest decision code. |
| `canResume` | `boolean` | Yes | Whether guidance is allowed. |
| `cycle` | `number` | Yes | Investigation cycle, starting at one. |
| `calls` | `number` | Yes | Engineering model calls. |
| `tokens` | `number` | Yes | Reported or reserved tokens. |
| `tokenLimit` | `number` | Yes | Lifetime engineering token cap. |
| `runs` | `number` | Yes | Jobs requested. |
| `history` | `string[]` | Yes | Controlled investigation events without user text. |

#### `FeedbackTicket`

| Field | Type | Required | Description |
|---|---|---|---|
| `closing` | `boolean` | No | Waiting for engineering synchronization. |
| `evidenceState` | `string` | No | The service reports `retained` or `blocked`. A blocked case cannot be resolved or resumed. |
| `board` | `number` | No | Azure Boards work item number. |
| `pullRequest` | `number` | No | Linked pull request number. |
| `build` | `number` | No | Gamma verification run. |
| `monitoringUntil` | `string` | No | UTC reassessment deadline for a probable resolution. |
| `investigation` | `FeedbackInvestigation` | No | Current gamma investigation. |
| `id` | `string` | Yes | Opaque ticket ID |
| `at` | `string` | Yes | UTC event time |
| `handle` | `string` | Yes | Opaque revision for resolution |
| `scenario` | `string` | Yes | Synthetic test journey |
| `scope` | `string` | Yes | Personal or connection |
| `finding` | `string` | Yes | Classified finding |
| `review` | `string` | Yes | Triage outcome |
| `priority` | `string` | Yes | Triage urgency |
| `reproduce` | `string` | Yes | Synthetic reproduction |
| `prompt` | `string` | Yes | Suggested implementation prompt for review |
| `helpful` | `boolean` | Yes | Positive rating |
| `hasDetail` | `boolean` | Yes | Member supplied additional details |

#### `SubmitRecommendationEventsRequest`

| Field | Type | Required | Meaning |
|---|---|---|---|
| `events` | `string[]` | Yes | Ordered receipt actions. Use `SubmitRecommendationEventsRequestFilterSensitiveLog` for redaction. |

#### `SubmitRecommendationEventsResponse`

| Field | Type | Required | Meaning |
|---|---|---|---|
| `acknowledged` | `boolean` | Yes | Safe to remove the submitted batch. |
| `applied` | `number` | Yes | Number of reaction upgrades committed. |

#### `SubmitChatFeedbackRequest`

| Field | Type | Required | Description |
|---|---|---|---|
| `feedbackToken` | `string` | Yes | Opaque proof from this assistant reply. |
| `helpful` | `boolean` | Yes | True for thumbs up. |
| `detail` | `string` | No | Optional note up to 1000 characters. |
| `statusOnly` | `boolean` | No | Read the vote without writing or scheduling work. |
| `extend` | `boolean` | No | Request one typing extension without a note. |

#### `ReplyRating`

The optional boolean `extensionUsed` indicates that the original deadline was extended.

| Field | Type | Required | Description |
|---|---|---|---|
| `helpful` | `boolean` | Yes | Original vote. |
| `hasDetail` | `boolean` | Yes | Whether an explanation was supplied. |
| `explainUntil` | `string` | No | UTC deadline for adding one explanation. Absence means the rating is final. |

#### `SubmitChatFeedbackResponse`

| Field | Type | Required | Description |
|---|---|---|---|
| `accepted` | `boolean` | Yes | Feedback accepted. False for status reads. |
| `rating` | `ReplyRating` | No | The saved selection and explanation status. |
| `reviewed` | `boolean` | No | Whether the vote has been reviewed. |

#### `ListChatSessionsResponse`

| Field | Type | Required | Description |
|---|---|---|---|
| `sessions` | `ChatSessionSummary[]` | Yes | Member's saved sessions, newest first. |

#### `MatchSuggestionResult`

This legacy type describes a stored suggestion. MACRS 2.0 returns [profile cards](#profile-cards-in-personal-chat) through `nextStep` and leaves the Discover suggestion slot unchanged.

| Field | Type | Required | Description |
|---|---|---|---|
| `status` | `SuggestionStatus` | Yes | Outcome of recording the suggestion (`RECORDED`, `PREMIUM_REQUIRED`, `MATCHING_OFF`, `UNAVAILABLE`). |
| `reasoning` | `string` | Yes | Short explanation for the member (1 to 280 characters). |

#### `MrOneHookPlanLimits`

| Field | Type | Required | Description |
|---|---|---|---|
| `dailyMessages` | `number` | No | Daily UTC message cap (present on `FREE`; absent when unlimited on `PRO`). |
| `maxSessions` | `number` | Yes | Maximum retained sessions (`1` on Free, `3` on Pro). |
| `attachmentsAllowed` | `boolean` | Yes | Whether attachments are permitted on the current plan. |
| `maxAttachmentBytes` | `number` | Yes | Maximum attachment size in bytes (`5242880` = 5 MiB). |
| `maxAttachmentsPerMessage` | `number` | Yes | Maximum attachments per turn (`3`). |

#### `MrOneHookProNoticeIdRequest`

| Field | Type | Required | Description |
|---|---|---|---|
| `noticeId` | `string` | Yes | ID of the notice to dismiss. |

#### `MrOneHookProStatus`

| Field | Type | Required | Description |
|---|---|---|---|
| `plan` | `MrOneHookPlan` | Yes | Effective plan (`FREE` or `PRO`). |
| `source` | `MrOneHookProSource` | Yes | Why the member has this plan (`NONE`, `SUBSCRIPTION`, `MEMBERSHIP`, `COMPLIMENTARY`). |
| `subscription` | `ProSubscription` | No | Latest standalone or scheduled continuation subscription, if any. |
| `canPurchase` | `boolean` | Yes | `true` when `PurchaseMrOneHookPro` would be accepted. |
| `offers` | `ProOffer[]` | Yes | Available billing options and prices. |
| `limits` | `MrOneHookPlanLimits` | Yes | Effective limits for the member's plan. |
| `attachmentUsage` | `AttachmentUsage` | No | Pro only: current month's file-processing allowance usage. |
| `notices` | `ProNotice[]` | Yes | Up to 20 notices, newest first. |

#### `ProductConnectionChatRequest`

| Field | Type | Required | Description |
|---|---|---|---|
| `recommendationEvents` | `string[]` | No | Up to 15 card receipts suffixed with .open, .dwell or .skip on the next personal turn. |
| `idempotencyKey` | `string` | No | UUID sent as `Idempotency-Key` header; becomes `requestId` so retries store once. |
| `message` | `string` | Yes | Up to `CONTEXT_MAX_INPUT_CHARACTERS` (default 4000) characters; may be `""` only when `attachmentIds` is non-empty. |
| `matchId` | `string` | No | Match ID (1 to 256 chars) for connection chat; omit for product chat. |
| `contextOptions` | `ContextOptions` | No | Controls `includeProfile` and `includeMessageHistory` (both default `true`). |
| `ephemeralMessageContext` | `EphemeralMessageContext` | No | Match messages as Chat message certificates (requires `matchId` and `includeMessageHistory`); its items also bind match-chat files. |
| `attachmentCertificates` | `string[]` | No | 1 to 3 Chat message certificates that bind this turn's match-chat files to their messages (requires `matchId` and `attachmentIds`). Their items only bind files: never excerpts, no message-history permission needed (a file the other person sent still needs it). |
| `contextRequestId` | `string` | No | UUID of a prior `ContextRequest` being answered (max 64 chars). |
| `sessionOptions` | `SessionOptions` | No | Persistence and session continuation options. |
| `attachmentIds` | `string[]` | No | 1 to 3 `READY` attachment UUIDs (Pro only; match-chat files must match `matchId` and need a certified item for their message). |

#### `ProductConnectionChatResponse`

| Field | Type | Required | Description |
|---|---|---|---|
| `feedbackToken` | `string` | No | Opaque receipt for this assistant reply. |
| `nextStep` | `ChatNextStep` | No | Optional server-owned choices for the latest reply. Ignore stale or unknown choices. |
| `reply` | `string` | Yes | Mr OneHook's reply (1 to 8000 characters). |
| `mood` | `Mood` | Yes | Mascot facial expression mood. |
| `needsMoreContext` | `boolean` | No | Connection chats only: `true` when Mr OneHook needs more local messages. |
| `contextRequest` | `ContextRequest` | No | Present when `needsMoreContext` is `true`. |
| `remainingMessages` | `number` | No | Free plan only: remaining daily messages after this turn. |
| `matchSuggestion` | `MatchSuggestionResult` | No | Legacy write result. Use `nextStep.profiles` for personal chat recommendations. |
| `contextUsed` | `ContextUsed` | Yes | Summary of context sources included in the prompt. |
| `requestId` | `string` | Yes | UUID of this turn. |
| `session` | `SavedSessionRef` | No | Present when the turn was saved to a session. |
| `evictedSessionIds` | `string[]` | No | Older saved sessions deleted (least recently active first) to stay within cap. |
| `plan` | `MrOneHookPlan` | No | Effective plan (`FREE` or `PRO`) used for this turn. |

#### `ProNotice`

| Field | Type | Required | Description |
|---|---|---|---|
| `noticeId` | `string` | Yes | Notice ID (pass to `DismissMrOneHookProNotice`). |
| `kind` | `ProNoticeKind` | Yes | Notice event kind. |
| `createdAt` | `string` | Yes | ISO-8601 timestamp. |
| `amountMinor` | `number` | No | Amount in minor currency units for charge/refund notices. |
| `currency` | `string` | No | ISO 4217 currency code (e.g. `INR`). |
| `at` | `string` | No | ISO-8601 relevant date (refund due date, first charge date, or Pro end date). |

#### `ProOffer`

| Field | Type | Required | Description |
|---|---|---|---|
| `billingPeriod` | `ProBillingPeriod` | Yes | `MONTHLY` or `YEARLY`. |
| `priceMinor` | `number` | Yes | Price in minor currency units (e.g. `79900` paise). |
| `currency` | `string` | Yes | ISO 4217 currency code (e.g. `INR`). |

#### `ProRefund`

| Field | Type | Required | Description |
|---|---|---|---|
| `status` | `ProRefundStatus` | Yes | `SCHEDULED`, `ISSUED`, or `CANCELLED`. |
| `amountMinor` | `number` | Yes | Refund amount in minor currency units. |
| `currency` | `string` | Yes | ISO 4217 currency code. |
| `dueAt` | `string` | Yes | ISO-8601 date when the refund is scheduled to be evaluated/issued. |
| `issuedAt` | `string` | No | ISO-8601 timestamp when issued. |

#### `ProSubscription`

| Field | Type | Required | Description |
|---|---|---|---|
| `status` | `ProSubscriptionStatus` | Yes | `PENDING`, `SCHEDULED`, `ACTIVE`, `GRACE`, or `ENDED`. |
| `billingPeriod` | `ProBillingPeriod` | Yes | `MONTHLY` or `YEARLY`. |
| `autoRenew` | `boolean` | Yes | Whether the subscription renews automatically. |
| `priceMinor` | `number` | Yes | Price per period in minor currency units (paise). |
| `currency` | `string` | Yes | ISO 4217 currency code (e.g. `INR`). |
| `pausedForMembership` | `boolean` | Yes | `true` while an active OneHook membership covers Pro. |
| `currentPeriodStart` | `string` | No | ISO-8601 start of current period. |
| `currentPeriodEnd` | `string` | No | ISO-8601 end of paid/grace Pro access. |
| `nextChargeAt` | `string` | No | ISO-8601 timestamp of next scheduled charge. |
| `scheduledStartAt` | `string` | No | `SCHEDULED` continuations only: first charge date. |
| `refund` | `ProRefund` | No | Yearly refund status when paused for a Pro-including membership. |
| `endedReason` | `ProEndedReason` | No | Present when `status === "ENDED"`. |
| `createdAt` | `string` | Yes | ISO-8601 creation timestamp. |

#### `PublicChatMessage`

| Field | Type | Required | Description |
|---|---|---|---|
| `role` | `PublicChatRole` | Yes | `system`, `user`, or `assistant`. |
| `content` | `string` | Yes | Message text. |

#### `PublicProductChatRequest`

| Field | Type | Required | Description |
|---|---|---|---|
| `messages` | `PublicChatMessage[]` | Yes | Conversation history; the final item is the visitor's latest message. |
| `userDemographics` | `UserDemographics` | No | Optional personalization hints. |
| `honeypot` | `string` | No | Bot trap field; must be omitted or empty string. |

#### `PublicProductChatResponse`

| Field | Type | Required | Description |
|---|---|---|---|
| `reply` | `string` | Yes | Mr OneHook's answer. |
| `mood` | `Mood` | Yes | Mascot facial expression mood. |

#### `PurchaseMrOneHookProRequest`

| Field | Type | Required | Description |
|---|---|---|---|
| `idempotencyKey` | `string` | Yes | UUID sent as `Idempotency-Key` header. |
| `billingPeriod` | `ProBillingPeriod` | Yes | `MONTHLY` or `YEARLY`. |
| `paymentToken` | `string` | No | Payment proof (1–16384 chars; StoreKit 2 JWS in prod, or `fake-ok` / `fake-decline` / `fake-decline-renewal` / `fake-error` in gamma). |

#### `SavedSessionRef`

| Field | Type | Required | Description |
|---|---|---|---|
| `sessionId` | `string` | Yes | UUID of the saved session. |
| `updatedAt` | `string` | Yes | ISO-8601 update timestamp. |
| `expiresAt` | `string` | Yes | ISO-8601 expiration timestamp. |
| `messageCount` | `number` | Yes | Total turns currently saved in the session. |

#### `SessionOptions`

| Field | Type | Required | Description |
|---|---|---|---|
| `persist` | `boolean` | No | Set `true` to start a new saved session. |
| `sessionId` | `string` | No | UUID of an existing session to continue (cannot be combined with `persist: false`). |
| `replaceLeastRecent` | `boolean` | No | Deprecated and ignored (LRU replacement is automatic). |

#### `UpdateMrOneHookProAutoRenewRequest`

| Field | Type | Required | Description |
|---|---|---|---|
| `autoRenew` | `boolean` | Yes | Enable (`true`) or disable (`false`) auto-renewal. |

#### `UploadChatAttachmentRequest`

*(Note: when calling `UploadChatAttachmentCommand`, `UploadChatAttachmentCommandInput` widens `body` to `BlobPayloadInputTypes`.)*

| Field | Type | Required | Description |
|---|---|---|---|
| `contentType` | `string` | Yes | Declared MIME type sent in `Content-Type` header (bytes are verified server-side). |
| `fileName` | `string` | Yes | Percent-encoded UTF-8 filename sent in `X-Attachment-Name` header (1–255 decoded chars). |
| `matchId` | `string` | No | Sent in `X-Attachment-Match-Id` when uploading a decrypted match-chat file (1 to 256 chars). |
| `messageId` | `string` | No | Sent in `X-Attachment-Message-Id`: the chat message holding the file. Required with `matchId`; the chat turn that uses the file sends a certificate for this message. |
| `body` | `Uint8Array` (`BlobPayloadInputTypes` in SDK input) | Yes | Raw file payload (1 byte to 5 MiB). |

#### `UserDemographics`

| Field | Type | Required | Description |
|---|---|---|---|
| `gender` | `string` | No | Optional visitor gender for tone personalization. |
| `sexualPreference` | `string` | No | Optional visitor preference for tone personalization. |

---

## Enums Reference

Every enum is exported as both a runtime `const` object and a TypeScript union type of its string values.

#### `AttachmentFailureReason`

| Key | Value | Meaning |
|---|---|---|
| `UNREADABLE` | `"UNREADABLE"` | Corrupt, encrypted, or empty content could not be read. |
| `TOO_LONG` | `"TOO_LONG"` | Media exceeded the length limit. |
| `PROCESSING_UNAVAILABLE` | `"PROCESSING_UNAVAILABLE"` | Processing budget reached or upstream AI reader failed. |

#### `AttachmentKind`

| Key | Value |
|---|---|
| `IMAGE` | `"image"` |
| `DOCUMENT` | `"document"` |
| `TEXT` | `"text"` |
| `AUDIO` | `"audio"` |
| `VIDEO` | `"video"` |

#### `AttachmentSource`

| Key | Value | Meaning |
|---|---|---|
| `UPLOAD` | `"upload"` | Uploaded directly by the member for Mr OneHook chat. |
| `MATCH_CHAT` | `"match_chat"` | Selected in a match chat and decrypted on device (one-turn use, never saved). |

#### `AttachmentStatus`

| Key | Value |
|---|---|
| `PROCESSING` | `"PROCESSING"` |
| `READY` | `"READY"` |
| `FAILED` | `"FAILED"` |

#### `ChatSessionRole`

| Key | Value |
|---|---|
| `USER` | `"user"` |
| `ASSISTANT` | `"assistant"` |

#### `ChatSessionScope`

| Key | Value |
|---|---|
| `PRODUCT` | `"product"` |
| `CONNECTION` | `"connection"` |

#### `ExcerptSpeaker`

| Key | Value |
|---|---|
| `SELF` | `"self"` |
| `MATCH` | `"match"` |

#### `Mood`

| Key | Value |
|---|---|
| `HAPPY` | `"Happy"` |
| `NEUTRAL` | `"Neutral"` |
| `THINKING` | `"Thinking"` |
| `SAD` | `"Sad"` |
| `EXCITED` | `"Excited"` |

#### `MrOneHookPlan`

| Key | Value | Meaning |
|---|---|---|
| `FREE` | `"FREE"` | 10 messages/UTC day, 1 saved session, no attachments. |
| `PRO` | `"PRO"` | Unlimited messages, 3 saved sessions, attachments enabled. |

#### `MrOneHookProSource`

| Key | Value | Meaning |
|---|---|---|
| `NONE` | `"NONE"` | On the Free plan. |
| `SUBSCRIPTION` | `"SUBSCRIPTION"` | Active or grace standalone Pro subscription. |
| `MEMBERSHIP` | `"MEMBERSHIP"` | OneHook membership tier includes Pro (e.g. Infinity). |
| `COMPLIMENTARY` | `"COMPLIMENTARY"` | Kept Pro grace period after a membership ended early. |

#### `ProBillingPeriod`

| Key | Value |
|---|---|
| `MONTHLY` | `"MONTHLY"` |
| `YEARLY` | `"YEARLY"` |

#### `ProEndedReason`

| Key | Value | Meaning |
|---|---|---|
| `CANCELLED` | `"CANCELLED"` | Auto-renew was turned off before period end. |
| `PAYMENT_FAILED` | `"PAYMENT_FAILED"` | Renewal retries failed through the 3-day grace period. |
| `INCLUDED_IN_MEMBERSHIP` | `"INCLUDED_IN_MEMBERSHIP"` | A OneHook membership now covers Pro. |
| `CONTINUATION_WITHDRAWN` | `"CONTINUATION_WITHDRAWN"` | "Keep Mr OneHook Pro" was withdrawn or membership renewed before start. |
| `REFUNDED` | `"REFUNDED"` | Remaining whole months of a yearly plan were refunded. |
| `PAYMENT_DECLINED` | `"PAYMENT_DECLINED"` | Initial purchase charge was declined. |

#### `ProNoticeKind`

| Key | Value |
|---|---|
| `PRO_PURCHASED` | `"PRO_PURCHASED"` |
| `PRO_RENEWED` | `"PRO_RENEWED"` |
| `PRO_RENEWAL_FAILED` | `"PRO_RENEWAL_FAILED"` |
| `PRO_ENDED` | `"PRO_ENDED"` |
| `PRO_PAUSED_FOR_MEMBERSHIP` | `"PRO_PAUSED_FOR_MEMBERSHIP"` |
| `PRO_REFUND_SCHEDULED` | `"PRO_REFUND_SCHEDULED"` |
| `PRO_REFUND_ISSUED` | `"PRO_REFUND_ISSUED"` |
| `PRO_REFUND_CANCELLED` | `"PRO_REFUND_CANCELLED"` |
| `PRO_RESUMED` | `"PRO_RESUMED"` |
| `PRO_CONTINUATION_SCHEDULED` | `"PRO_CONTINUATION_SCHEDULED"` |
| `PRO_CONTINUATION_CANCELLED` | `"PRO_CONTINUATION_CANCELLED"` |
| `PRO_CONTINUATION_STARTED` | `"PRO_CONTINUATION_STARTED"` |
| `ATTACHMENT_USAGE_WARNING` | `"ATTACHMENT_USAGE_WARNING"` |

#### `ProRefundStatus`

| Key | Value |
|---|---|
| `SCHEDULED` | `"SCHEDULED"` |
| `ISSUED` | `"ISSUED"` |
| `CANCELLED` | `"CANCELLED"` |

#### `ProSubscriptionStatus`

| Key | Value | Meaning |
|---|---|---|
| `PENDING` | `"PENDING"` | Initial purchase charge is in progress. |
| `SCHEDULED` | `"SCHEDULED"` | "Keep Pro" scheduled for `scheduledStartAt`. |
| `ACTIVE` | `"ACTIVE"` | Paid and active until `currentPeriodEnd`. |
| `GRACE` | `"GRACE"` | Renewal declined; retried daily for 3 days while Pro stays active. |
| `ENDED` | `"ENDED"` | Subscription ended (see `endedReason`). |

#### `PublicChatRole`

| Key | Value |
|---|---|
| `SYSTEM` | `"system"` |
| `USER` | `"user"` |
| `ASSISTANT` | `"assistant"` |

#### `SuggestionStatus`

| Key | Value | Meaning |
|---|---|---|
| `RECORDED` | `"RECORDED"` | Saved in Matching; candidates appear in Discover as Mr. OneHook cards. |
| `PREMIUM_REQUIRED` | `"PREMIUM_REQUIRED"` | Suggestions require Super tier or above. |
| `MATCHING_OFF` | `"MATCHING_OFF"` | Member's matching mode is off (`OFF` or `ERASING`). |
| `UNAVAILABLE` | `"UNAVAILABLE"` | Matching service is unconfigured or temporarily unavailable. |

## Generated log filters

Use these generated helpers before passing data to a logger. They mask fields marked sensitive in Smithy. Keep all chat content out of logs too.

#### `ChatSessionMessageFilterSensitiveLog`

Masks the feedback token on a stored message.

#### `ChatSessionDetailFilterSensitiveLog`

Applies the message filter to session history.

#### `GetChatSessionResponseFilterSensitiveLog`

Filters the session inside a response.

#### `ProductConnectionChatResponseFilterSensitiveLog`

Masks the opaque receipt on a live reply.

#### `SubmitRecommendationEventsRequestFilterSensitiveLog`

Redacts the member’s event batch in SDK logs.

#### `SubmitChatFeedbackRequestFilterSensitiveLog`

Masks the receipt and optional detail.
