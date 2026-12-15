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
| Find me someone who enjoys hiking and books | If matching is enabled, preview an allowlisted preference and ask the member to confirm or cancel |
| Is my matching on? | Read the current matching mode from OneHook State |
| What is my plan? | Report the verified Mr OneHook entitlement |
| Help me reflect | A short reflection prompt based on an explicit goal, if available |
| I feel lonely | Supportive language and a small optional step |
| They asked for space | Respect the boundary, including a request for no contact |
| Help me apologize | Draft an apology that leaves room for the recipient to decide |
| Plan our anniversary | A shared activity with no booking |
| Rate last reply helpful | Count a positive response for the latest saved exchange |
| Rate last reply unhelpful | Count a negative response for the latest saved exchange |

“What is OneHook?”, “What is a hook?” and “Is matching optional?” use the same reviewed answers in public and member chat. Maintain these short answers alongside section 1 of OneHookClient’s `CRUX.md`.

The first six examples skip Azure OpenAI and the product guide for simple text-only requests. An authenticated turn still checks authorization, rate limits, quota and any requested session. Suggestions and drafts never send a message, reserve a venue or list real candidates.

## Memory and check-ins

Personalization is opt-in. In a personal chat, send one instruction at a time.

| Instruction | Result |
| --- | --- |
| Remember I like music | Add a supported activity |
| Remember my goal is friendship | Replace the goal |
| Remember my style is gentle | Set a tone preference for model-assisted replies |
| Enable weekly check-ins | After a week, offer a check-in during the next eligible personal request |
| Disable weekly check-ins | Stop future reminders |
| Show my memory | Show saved preferences and check-in status |
| Forget music / Forget my style / Forget my goal | Remove an individual value |
| Forget my memory | Clear preferences and reminders |

The [memory store](../backend/src/agent/memory.ts) accepts enumerated choices only. It never learns preferences from a conversation automatically. Personal preferences stay out of connection tools, matching writes and attachment turns. A member can receive a weekly prompt with a date plan, icebreaker or matching-refinement request. There are no background notifications. Concurrent edits and reminders use conditional writes.

Controls consume no daily quota and create no session messages. Ordinary personalized answers can appear in saved chat history. Clearing preferences leaves that history intact. Delete the relevant conversations to remove those copies. The service ignores expired preferences 90 days after the last explicit update. Blob cleanup is asynchronous. Account erasure covers preferences, sessions and pending actions. Feedback emits one boolean and stores a short-lived deduplication marker per saved exchange. No prompt or answer goes into the feedback metric.

## Emotional support

[Support tools](../backend/src/agent/support.ts) handle simple requests for grounding, loneliness, rejection, boundaries, reflection and celebration. Explicit danger cues in the latest typed question take a local path in both chats. The response offers immediate safety steps and human support. The member path bypasses the model, daily quota, session writes and agent tools after authentication and entitlement resolution. This language check covers selected English, Hindi and Hinglish phrases. It can miss indirect wording or misinterpret context. It does not screen uploaded media or provide clinical assessment. Review examples with qualified safety reviewers before widening access.

Review references include [NIMH on helping someone at risk](https://www.nimh.nih.gov/health/publications/5-action-steps-to-help-someone-having-thoughts-of-suicide), [WHO on grounding](https://www.who.int/thailand/news/feature-stories/detail/doing-what-matters-in-times-of-stress), [NHS on loneliness](https://www.nhs.uk/mental-health/feelings-symptoms-behaviours/feelings-and-symptoms/feeling-lonely/) and [The Hotline on device safety](https://www.thehotline.org/plan-for-safety/internet-safety/).

## Boundaries

1. [contextRoutes](../backend/src/contextRoutes.ts) authenticates the user, checks the plan and translates failures into HTTP responses. [runTurn](../backend/src/agent/runTurn.ts) coordinates the domain operations. The match and requested session are loaded concurrently. Session and member data are always scoped to the authenticated subject.
2. [turnContext](../backend/src/agent/turnContext.ts) loads the current attachments concurrently and verifies Chat certificates before constructing bounded excerpts. The server enforces the current profile and message permissions. Connection text never becomes a Discover instruction.
3. [OneHookAgent](../backend/src/agent/orchestrator.ts) can answer directly, ask the model for a final answer, or execute up to three distinct permitted reads followed by one final completion. A second tool plan, an unknown read, extra arguments or a write proposal after a read fails closed. Both completions share a 12-second model deadline. Recent history fits within 16,000 serialized characters and includes only complete exchanges. The deadline excludes storage, authentication and OneHook service calls.
4. [Read tools](../backend/src/agent/capabilities.ts) receive the question plus permitted profile overlap or opt-in personal preferences. They cannot choose a member, call arbitrary URLs or use credentials. [Public references](../backend/src/knowledge/dates.ts) cover Bengaluru, Delhi, Hyderabad, London, Mumbai and virtual tours. They are curated links. Check hours, availability and prices with the venue. The [product guide](../backend/src/knowledge/product.ts) ranks up to five sections locally and shares one refresh across callers. The index excludes technical sections and refreshes after ten minutes. During an outage, cached sections expire after 24 hours.
5. [Discover](../backend/src/agent/discover.ts) requires a direct personal command and a separate confirmation within five minutes. A new proposal supersedes the old one. [ActionStore](../backend/src/agent/actions.ts) binds the approval to the member and session, checks it once under a blob ETag, then the AWS client rechecks matching mode and generation. The server derives a limited set of supported topics from the current question. It never forwards model-written preferences. Matching uses the existing signed OneHook API and member token. Only a confirmed write returns `RECORDED`. Treat `UNAVAILABLE` as an uncertain outcome and check Discover before making another request.
6. [turnStorage](../backend/src/agent/turnStorage.ts) handles opt-in sessions and file finalization. A valid request for more message context is returned once. The client can select, confirm and certify messages locally. Echo the returned `contextRequest.requestId` as the follow-up's context pointer. The UUID must match a one-use pending search with the same subject, question, match, session, flags and files, within five minutes and the requested message limit. Authorization and certificates are checked again.

## Retries

Generate a fresh UUID `Idempotency-Key` for each new turn. After a transport failure, reuse it with the identical body. A response asking for more context starts a new turn with a **new key** and the previous `contextRequest.requestId` as `contextRequestId`.

[BlobTurnJournal](../backend/src/agent/turnJournal.ts) atomically claims a key in `aisessions/turns/`. It stores hashed references, a request digest, context-use flags/counts and outcome metadata. It stores no question, answer, certificate, file content or token. The storage lifecycle makes claims eligible for cleanup after one day. Account erasure removes them too. This guards retries during that window. There is no distributed transaction between Azure Storage and Matching.

| HTTP outcome | Client action |
| --- | --- |
| 200 on replay | Use the saved response and current session summary. No new model call, quota charge or Discover write occurred. |
| 409 `TURN_IN_PROGRESS` | Back off. An unfinished claim can also mean processing was interrupted after dispatch. Do not issue the action with a new key. |
| 409 `ACTION_EXPIRED_OR_USED` | The pending action is expired, mismatched or already consumed. Check the outcome before starting a new action. |
| 409 `TURN_KEY_REUSED` | A different request used this key. Fix the client key mapping. |
| 409 `TURN_ALREADY_COMPLETED` | The answer cannot be replayed, for example an unsaved or deleted turn. Refresh the session or Discover before taking further action. |

## Current public information

In gamma, “Weather in London” and “Plan a date in Delhi now” use the current hourly forecast. The city must be explicit. Supported locations are Delhi, Bengaluru, Mumbai, Hyderabad, London, Chennai, Pune, Kolkata, Jaipur, New York, Singapore and Dubai. City centres are fixed. The request contains no profile, message, device location or member credential. The service coalesces concurrent requests per city, respects HTTP expiry, validates units and freshness and gives a local alternative during outages. It never treats forecasts as observed conditions or venue availability.

Forecasts are adapted from [MET Norway Locationforecast](https://api.met.no/weatherapi/locationforecast/2.0/documentation) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The displayed temperature is rounded. Each answer links to the underlying data. The [public adapter](../backend/src/knowledge/forecast.ts) is independent of the OneHook AWS client.

## Progress in a client

The [gamma guide](https://chatbot.gamma.onehook.club/guide/) is the public product chat. It uses no member token. Its [browser reader](../backend/src/static/guide/stream.mjs) works with either chat POST. The host controls authentication and retries. For a signed-in request keep using the existing ID token, body and idempotency key.

- JSON is the default. To opt into server-sent events, send exactly `Accept: text/event-stream`.
- Validate the HTTP status first. Early rejections such as invalid input or authentication still return normal HTTP errors.
- Read a sequence of `progress` events with `phase` and `elapsedMs`. Possible phases include `accepted`, `context`, `drafting`, `tools` and `saving`. Some phases can repeat.
- A `result` event contains the validated JSON response. A `failure` event contains the error and its intended HTTP status. An interrupted stream with neither outcome is ambiguous. Retry with the same key.
- Only progress is incremental. The API withholds model output until the final response passes validation. Clearing the preview aborts the browser request and drops local messages. It cannot undo a server operation.

## Extension and measurement

Implement a small `ReadTool` and register it with a description in `capabilities.ts`. Use anchored direct matching only for unambiguous requests. Add tests covering revoked permissions, ambiguous wording, the model-call count and invalid tool requests. A side effect needs its own server-side policy and a typed backend adapter. Swap the model by implementing [ChatModel](../backend/src/agent/model.ts).

The default route uses the existing Azure deployment. `AZURE_OPENAI_FAST_DEPLOYMENT` optionally selects a second deployment on that account for short first-turn personal prompts. `AZURE_OPENAI_FALLBACK_DEPLOYMENT` permits at most one fallback for selected transient provider responses across an entire turn. Both are optional and unset by default. Expired deadlines and policy or authentication failures are terminal. Use distinct deployment names. Model telemetry includes route, duration and aggregate token counts when available.

Successful JSON responses expose `Server-Timing: turn;dur=…` in milliseconds from plan resolution through turn completion. The browser also incurs network and authentication time. The Azurite test measures local saved date turns separately. Run `npm test`, `npm run test:e2e`, `npm run test:stress` and `npm run test:browser` under `backend/`. Compare direct and model-assisted requests separately using synthetic data. Never log prompts, certificates, tokens or profile values.
