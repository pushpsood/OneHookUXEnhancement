# Mr OneHook member turns

The existing `POST /api/member/product-connection-chat` endpoint handles both general help and a single authorized connection. The public homepage mascot has no member tools. Clients can use the same Smithy SDK for short actions and open-ended questions.

## Try it

| Member message | Expected behavior |
| --- | --- |
| Plan a date in Mumbai | A short plan with a tourism source and a draft invitation |
| Plan a virtual date | A virtual museum activity and its source |
| What do we have in common? | Shared fields when the member includes an authorized match and both profiles permit them |
| Give me an icebreaker | A draft based on an available shared interest, otherwise a general opener |
| Weekly check-in | A short activity both partners can try |
| Improve my matches | Questions to clarify preferences, with no change to Discover |
| How do I tell them I need space? | A model-assisted draft that the member can edit |
| Find me someone who enjoys hiking and books | An explicit product-chat preference request, subject to the model proposal, matching mode and entitlement |

“What is OneHook?”, “What is a hook?” and “Is matching optional?” use the same reviewed answers in public and member chat. Maintain these short answers alongside section 1 of OneHookClient’s `CRUX.md`.

The first six examples skip Azure OpenAI and the product guide for simple text-only requests. An authenticated turn still checks authorization, rate limits, quota and any requested session. Suggestions and drafts never send a message, reserve a venue or list real candidates.

## Boundaries

1. [contextRoutes](../backend/src/contextRoutes.ts) authenticates the user, checks the plan and translates failures into HTTP responses. [runTurn](../backend/src/agent/runTurn.ts) coordinates the domain operations. The match and requested session are loaded concurrently. Session and member data are always scoped to the authenticated subject.
2. [turnContext](../backend/src/agent/turnContext.ts) loads the current attachments concurrently and verifies Chat certificates before constructing bounded excerpts. The server enforces the current profile and message permissions. Connection text never becomes a Discover instruction.
3. [OneHookAgent](../backend/src/agent/orchestrator.ts) can answer directly, ask the model for a final answer, or execute one named read followed by one final completion. Both completions share a 12-second model deadline. There are no automatic model retries. Recent history fits within 16,000 serialized characters and includes only complete exchanges. The deadline excludes storage, authentication and OneHook service calls.
4. [Read tools](../backend/src/agent/capabilities.ts) only receive the question and permitted profile overlap. They cannot choose a member, call arbitrary URLs or use credentials. [Public references](../backend/src/knowledge/dates.ts) cover Bengaluru, Delhi, Hyderabad, London, Mumbai and virtual tours. They are curated links. Check hours, availability and prices with the venue. The [product guide](../backend/src/knowledge/product.ts) ranks up to five sections locally and shares one refresh across callers. A warm cache serves the last successful guide during refresh.
5. [Discover](../backend/src/agent/discover.ts) requires a direct member command and a valid model proposal. The server derives a limited set of supported topics from the current question. It never forwards model-written preferences. Matching uses the existing signed OneHook API and member token. Only a confirmed write returns `RECORDED`. Treat `UNAVAILABLE` as an uncertain outcome and check Discover before making another request.
6. [turnStorage](../backend/src/agent/turnStorage.ts) handles opt-in sessions and file finalization. A valid request for more message context is returned once. The client can select, confirm and certify messages locally. Echo the returned `contextRequest.requestId` as the follow-up's context pointer. This UUID limits repeat requests and grants no permission. Authorization and certificates are checked again.

## Retries

Generate a fresh UUID `Idempotency-Key` for each new turn. After a transport failure, reuse it with the identical body. A response asking for more context starts a new turn with a **new key** and the previous `contextRequest.requestId` as `contextRequestId`.

[BlobTurnJournal](../backend/src/agent/turnJournal.ts) atomically claims a key in `aisessions/turns/`. It stores hashed references, a request digest, context-use flags/counts and outcome metadata. It stores no question, answer, certificate, file content or token. The storage lifecycle makes claims eligible for cleanup after one day. Account erasure removes them too. This guards retries during that window. There is no distributed transaction between Azure Storage and Matching.

| HTTP outcome | Client action |
| --- | --- |
| 200 on replay | Use the saved response and current session summary. No new model call, quota charge or Discover write occurred. |
| 409 `TURN_IN_PROGRESS` | Back off. An unfinished claim can also mean processing was interrupted after dispatch. Do not issue the action with a new key. |
| 409 `TURN_KEY_REUSED` | A different request used this key. Fix the client key mapping. |
| 409 `TURN_ALREADY_COMPLETED` | The answer cannot be replayed, for example an unsaved or deleted turn. Refresh the session or Discover before taking further action. |

## Extension and measurement

Implement a small `ReadTool` and register it with a description in `capabilities.ts`. Use anchored direct matching only for unambiguous requests. Add tests covering revoked permissions, ambiguous wording, the model-call count and invalid tool requests. A side effect needs its own server-side policy and a typed backend adapter. Swap the model by implementing [ChatModel](../backend/src/agent/model.ts).

Successful member responses expose `Server-Timing: turn;dur=…` in milliseconds from plan resolution through turn completion. The browser also incurs network and authentication time. The Azurite test measures local saved date turns separately. Run `npm test` and `npm run test:e2e` under `backend/`. Compare direct and model-assisted requests separately using synthetic data. Never log prompts, certificates, tokens or profile values.
