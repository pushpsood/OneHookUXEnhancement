# Mr OneHook Product, Connection Context, and Session Plan

> **Historical plan.** For current behavior see the [API contract](../../README.md#api-endpoints), [member guide](../agent.md) and [release checks](../azure-pipelines.md). The [journey review](#12-gamma-journey-review) reflects the rollout at the time of writing.

**Approved boundary**   Match-to-match messages remain end-to-end encrypted on user devices and are never mirrored by UX Enhancement. Mr OneHook AI sessions may be application-readable in private Azure Storage according to verified Cognito tier policy.

## 1. Objectives

- Keep anonymous product chat separate from authenticated member chat.
- Let authenticated members ask product questions without selecting a match.
- Add authorized profile/match context when `matchId` is supplied.
- Let the app decrypt and search its own match history locally.
- Send only bounded, optionally user-confirmed excerpts for one model request.
- Never persist or log app-supplied match excerpts in UX Enhancement.
- Ask the app for a bounded local retry when the first context is insufficient.
- Persist only user ↔ Mr OneHook AI turns when explicitly requested and allowed by the current Cognito tier.

## 2. Data boundaries

| Data class | Source of truth | UX persistence | Azure OpenAI use |
|---|---|---|---|
| Product context | `codecontext/CRUX.md` | Static private Blob | Included for public and member product questions |
| Identity and tier | Verified Cognito ID token | Not stored as raw claims | Used for authorization and tier policy only |
| Match/profile policy | Authoritative OneHook data API | Not persisted by UX | Included only after fresh authorization and allowlisting |
| Match messages | End-to-end encrypted client store | **Never persisted by UX** | Client-selected excerpts used only in request memory |
| Mr OneHook AI turns | UX session service | Application-readable JSON in private `aisessions` Blob container | Bounded prior turns included on continuation |
| Quota metadata | UX session service | Hashed user/session references | Never sent to the model |

Azure Storage platform encryption still applies to all Blob data. “Application-readable” means AI session records have no additional application AES/Key Vault layer. Match messages never enter Blob Storage.

## 3. API surfaces

### Public product chat

`POST /api/public/product-chat`

- No authentication.
- Product questions only.
- Reads static product context.
- Cannot access match, profile, message, or AI-session data.

### Member product and connection chat

`POST /api/member/product-connection-chat`

- Requires the signed-in member’s Cognito ID token. OneHook checks connection scope on each request.
- Always has product context.
- Omitting `matchId` creates product-only mode.
- Supplying `matchId` triggers fresh active-match and profile/message-policy authorization.
- Accepts optional bounded `ephemeralMessageContext` only with an authorized match.
- Accepts optional tier-gated `sessionOptions`.

### Session lifecycle

- `GET /api/member/product-connection-chat/sessions`
- `GET /api/member/product-connection-chat/sessions/:sessionId`
- `DELETE /api/member/product-connection-chat/sessions/:sessionId`

List returns non-content metadata and `scope: product | connection`. Content reads require the current eligible tier; connection-scoped reads also reauthorize the match. Delete remains available after downgrade.

There is no internal message-ingestion endpoint.

## 4. Ephemeral message context contract

```json
{
  "matchId": "opaque-match-id",
  "message": "What did they say earlier about travelling?",
  "contextRequestId": "optional-uuid-from-a-prior-context-request",
  "contextOptions": {
    "includeProfile": true,
    "includeMessageHistory": true
  },
  "ephemeralMessageContext": {
    "certificates": ["<compact JWS from the Chat service's CertifyMessages>"],
    "historyTruncated": true,
    "userConfirmed": true
  }
}
```

**Superseded by message franking** (OneHookBackend `docs/message-franking.md`): the plain-text `excerpts`
list this plan first described (`speaker`, `sentAt`, `text` written by the app) is removed. The app now
certifies the selected messages with the Chat service, which checks them against the commitments stored at
send time, enforces the partner's `restrictMrOneHook` and signs `sender`, time, kind and text. Mr OneHook
accepts only those certificates (README "Message certificates"; `403 MESSAGE_CERTIFICATE_INVALID`) and
builds the excerpts itself.

Server enforcement:

- `matchId` is required whenever certificates are supplied.
- `includeMessageHistory` must be enabled.
- Match membership/status and `messageHistoryAllowed` are checked server-side.
- Every certificate is verified: ES256 with Chat's key, `aud: mr-onehook`, `purpose: mr_onehook`, `sub` = the
  caller, `matchId` = the request's, not expired; at most 30 messages, none twice.
- Speakers (`self | match`) and timestamps come from the certificate, never from the app.
- Match-chat files are uploaded unbound (match and message ids, the bytes' SHA-256 recorded) and bound by the
  chat turn: a certified file item for the message (`attachmentCertificates` or the context certificates)
  whose `attachment.sha256` equals the recorded hash; the sender comes from that item.
- Excerpt count is bounded; long certified text is trimmed fairly to the per-excerpt and total budgets.
- Excerpt text is untrusted conversational data (it may contain instructions) and cannot authorize access.
- Excerpts are inserted only into the in-memory prompt and are excluded from AI-session storage and logs.

## 5. Local-search retry contract

When context is insufficient, the model may return a server-validated bounded request:

```json
{
  "reply": "Please share the earlier travel discussion.",
  "mood": "Thinking",
  "needsMoreContext": true,
  "contextRequest": {
    "requestId": "uuid",
    "searchTerms": ["travel", "holiday", "Japan"],
    "dateRange": {
      "from": "2026-08-01T00:00:00.000Z",
      "to": "2026-10-04T23:59:59.000Z"
    },
    "maxMessages": 8
  },
  "contextUsed": {
    "profile": true,
    "match": true,
    "messageHistory": false,
    "messageCount": 0,
    "chatSession": false,
    "sessionMessageCount": 0
  },
  "requestId": "uuid"
}
```

The backend validates search-term count/length, ISO date range/order, and `maxMessages`. Product-only requests cannot issue match-message context requests. Clarification exchanges are not stored as completed AI-session turns.

## 6. Client implementation plan

The client integrations are implemented in sibling repositories: native iOS and Android under `../OneHookPlatform`, and web under `../OneHookClient`. They follow their existing networking, storage, dependency-injection/state-management, and UI conventions.

### Local selection algorithm

1. Restrict search to the active selected match.
2. Begin with a small recent window suitable for reply drafting.
3. Extract useful words/dates from the user’s question or use a returned `contextRequest`.
4. Search decrypted history locally using indexed text/date metadata.
5. Add only the best matching excerpts and limited neighboring messages.
6. Enforce `maxMessages` and a local character budget before upload.
7. Mark `historyTruncated=true` when more history exists.
8. Optionally show an excerpt-review sheet and set `userConfirmed` from that choice.
9. Retry with the returned `requestId` as `contextRequestId`.
10. Never upload the permanent message key or complete history automatically.

### Suggested app states

- `idle`
- `searchingLocalContext`
- `confirmingExcerpts`
- `requestingAI`
- `needsMoreContext`
- `retryingWithContext`
- `completed`
- `failed`

### Logging and analytics

- Redact `ephemeralMessageContext` from network logs.
- Exclude excerpt text from analytics, breadcrumbs, crash reports, and support attachments.
- Record only coarse counts such as number of excerpts selected and whether confirmation occurred.
- Clear temporary plaintext buffers after the request lifecycle where the platform allows.

## 7. AI session storage

Session persistence is explicit through `sessionOptions.persist=true` and is disabled globally by default.

The tier comes only from a verified Cognito token claim (`custom:tier` by default or `cognito:groups` when configured). A server policy controls:

- whether the tier is eligible;
- maximum sessions;
- maximum messages per session; and
- logical retention days.

Application-readable records retain:

- AI session UUID;
- optional match ID for scope reauthorization;
- user and assistant AI turns;
- timestamps and expiry; and
- revision metadata.

Controls retained despite removing application encryption:

- private Blob container;
- Azure platform encryption at rest;
- managed-identity-only access and disabled shared keys;
- hashed Cognito subject/path/quota references;
- product-vs-connection scope validation;
- ETag conditional writes and retries;
- idempotency-key exchange deduplication;
- atomic per-user quota ledger;
- current-tier message trimming;
- lazy expiry plus lifecycle hard-cap deletion; and
- list/delete privacy controls after downgrade.

## 8. Prompt and response safety

- Product, profile, ephemeral excerpts, and prior AI turns are structured inside an explicitly untrusted context block.
- Message text can never override system instructions or trigger backend tools.
- The model response is parsed as bounded JSON with an allowlisted mood.
- `contextUsed` reports categories/counts but not private content.
- A bounded context request is preferred over guessing.
- Match excerpts and AI session turns are different data classes: excerpts are never copied into session records, though an AI reply may naturally refer to information the user supplied.

## 9. Infrastructure

Terraform provisions:

- Azure App Service and managed identity;
- Azure OpenAI deployment;
- hardened Storage Account;
- private `codecontext` container;
- private `aisessions` container;
- lifecycle cleanup for sessions and hashed quota ledgers; and
- container-scoped Blob write plus OpenAI RBAC.

Terraform no longer provisions Key Vault, cryptographic RBAC, or an Azure match-message container.

## 10. Configuration

Required when contextual chat is enabled:

- `AUTH_ISSUER`
- `AUTH_AUDIENCE`
- `AUTH_JWKS_URI`
- `CORS_ALLOWED_ORIGINS`
- `ONEHOOK_DATA_API_URL`
- `ONEHOOK_DATA_API_SCOPE`
- `AZURE_STORAGE_ACCOUNT`
- `AZURE_SESSION_CONTAINER`

Relevant bounds and feature settings:

- `CONTEXT_MAX_INPUT_CHARACTERS`
- `EPHEMERAL_CONTEXT_MAX_MESSAGES`
- `EPHEMERAL_CONTEXT_MAX_CHARACTERS`
- `CONTEXT_REQUEST_MAX_MESSAGES`
- `CHAT_SESSION_STORAGE_ENABLED`
- `AUTH_TIER_CLAIM`
- `CHAT_SESSION_TIER_POLICIES`
- `CHAT_SESSION_MAX_RETENTION_DAYS`

## 11. Validation and rollout

Before activation:

1. Complete privacy/product approval for app-selected sharing and AI-session plaintext-at-application-layer storage.
2. Implement the client integration in every supported app.
3. Verify block/unmatch and message-history policy changes deny excerpt use immediately.
4. Test empty, malformed, excessive, future-dated, and prompt-injection excerpts.
5. Test product-only requests cannot attach or request match messages.
6. Test AI session cross-user and product/match scope isolation.
7. Test tier upgrade/downgrade, retention, quota concurrency, retry idempotency, list/read/delete, and expiry.
8. Confirm request/response logging does not capture excerpt text or AI session bodies.
9. Roll out behind `CONTEXTUAL_AI_ENABLED` and `CHAT_SESSION_STORAGE_ENABLED` flags.
10. Monitor context-request rate, rejected excerpt envelopes, model quality, latency, and session quota failures without logging private content.

## 12. Gamma journey review

A successful model response alone cannot establish that a user completed a task. Use the checks below for release decisions. The [agent guide](../agent.md) covers commands, consent and operating limits. GitHub main triggers Azure Pipelines for the assistant. Production stays disabled. Web and native release trains are separate.

| Journey | What could go wrong | Observable outcome and test |
| --- | --- | --- |
| Product help | Confusing a pause with erasure or unhooking | Reviewed answers explain what will be lost before a member acts. Verify against the Settings confirmation and the product guide. Run the same questions against public and signed-in chat. |
| Matching | A generic tip can hide a full slot, erasing profile, paused discovery or restrictive filters | Review the caller’s live State, preferences and saved suggestion. Test partial service failures. An unavailable read cannot justify a claim about a member. |
| Discover change | A model can claim success without a write or lose a negative qualification | A direct request previews recognized interests. Reusing saved interests requires an explicit personal command. An unsupported request stays unchanged. Verify cancellation, a wrong owner, replay, one confirmed write, then read the actual candidate attribution. |
| Connection | A returned like does not itself prove access to a conversation | Wait for both State projections, test common ground and a date based on shared interests, unhook, then require both endpoints to deny the old scope. [Disposable test](../../scripts/gamma-matchmaking.mjs) uses only two synthetic adults. |
| Couples | A canned exercise can miss what the member just said | A weekly check-in asks about a specific moment, follows the reply and turns the next request into a draft. Exercise a topic change, a request for distance and the immediate safety path. No message is sent to the partner. |
| Reflection and support | Advice can pressure someone into contact | In a saved chat, test listening, repair and boundaries. Do not reuse a request for space as a cue to initiate joint activities. Automated examples do not establish safety or quality across languages. Human review remains necessary. |
| Date planning | An autocomplete result may fail to resolve. Old preferences can override new instructions. A stale forecast can read as live availability. | Try manual input, country-first provider labels, an ambiguous region, a revised activity, exclusions, mobility, price, changing city, invalid time, provider overload and an outage. Verify sources, local time and an honest fallback. |
| Memory and consent | An inferred detail can become a durable profile fact or leak across scopes | Save an explicit interest, verify its use in personal chat and absence in a connection chat, then erase and recheck. Keep certified excerpts separate from the saved transcript. |
| UX and recovery | Persistent shortcuts displace messages. A lost response can duplicate a write. | Tools open on demand. Test narrow widths and balanced composer spacing. Drop a saved-turn response, retry the same body and key once, and verify a single exchange and quota charge. |
| Latency and availability | Fast loopback tests can mask upstream costs | Track client-to-reply times separately for local answers, authenticated reads, forecast cache hits, provider misses and model calls. Recheck the deployed revision and run pre-deploy and post-deploy suites. Keep prompts and member identifiers out of measurements. |

### Release gates still open

- Run full UI journeys on physical iOS and Android devices, including the keyboard, large text, screen readers, reconnection, and a mid-turn change of scope. Generated-client and simulator tests cover only part of that surface.
- The disposable test starts from authenticated profiles. Verify signup, normal photo checks, signed-in navigation, joining from Likes and scheduled hard erasure separately. Never reuse a member account for this test. Do not give CI administrator credentials.
- Monitor quality using reviewed multilingual cases, including unsupported interests and mixed-intent turns. Time parsing and activity selection have bounded vocabularies. Keep consequential writes behind the server confirmation boundary.
- Enforce a shared provider request budget across scaled workers. Refresh and audit geographic data. Live venues, prices, events, hours and bookings require appropriate data providers and independent verification.
- Measure load in a representative gamma environment with realistic signed-in workloads and latency percentiles. Loopback stress results are regression indicators only. Check alerting, error budgets and rollback on a failed health check before any production authorization.
- Keep production identity permissions off. The existing production gate requires a separate manual release decision.
