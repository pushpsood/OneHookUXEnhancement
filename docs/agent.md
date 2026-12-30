# Mr OneHook member turns

See [specialist routing, response checks and feedback](feedback-and-guardrails.md) for the gamma review lifecycle and its privacy boundaries.

The existing `POST /api/member/product-connection-chat` endpoint handles both general help and a single authorized connection. The public homepage mascot has no member tools. Clients can use the same Smithy SDK for short actions and open-ended questions.

See [recommendations in personal chat](recommendations.md) for the planner, model choices, data flow and release checks.

## Gamma model routing

The [task router](../backend/src/agent/chatRouting.ts) gives relationship advice, emotional support, date planning and matchmaking to Sol when inference is needed. Luna handles profile headlines, icebreakers, quick messages, everyday conversation and the public homepage. Sensitive cues take precedence over a request for a short draft in member chat. Local safety responses, authorization, profile retrieval, consent and deterministic actions remain outside model control. A model call can retry once within its existing member turn budget. It stays on the assigned model.

## Try it

| Member message | Expected behavior |
| --- | --- |
| Plan a date in Mumbai | A short plan with a tourism source and a draft invitation |
| Plan a virtual date | A virtual museum activity and its source |
| What do we have in common? | Shared fields when the member includes an authorized match and both profiles permit them |
| Give me an icebreaker | A draft based on an available shared interest, otherwise a general opener |
| Weekly check-in | A question about one recent moment. In a saved conversation the next turns develop a request and an invitation |
| Improve my matches | Review the signed-in account’s matching state, capacity and filters in gamma |
| How do I tell them I need space? | A model-assisted draft that the member can edit |
| Find me someone who enjoys hiking and books | Ask Matching for eligible profiles. Show at most five cards here in chat |
| Show my picks | Use my preferences to suggest matches in this chat |
| Is my matching on? | Read the current matching mode from OneHook State |
| What is my plan? | Report the verified Mr OneHook entitlement |
| Help me reflect | A short reflection prompt based on an explicit goal, if available |
| I feel lonely | Supportive language and a small optional step |
| They asked for space | Respect the boundary, including a request for no contact |
| Help me apologize | Clarify what happened, then draft a specific apology. A recent request for space changes this to a private reflection |
| Plan our anniversary | A shared activity with no booking |
| Rate last reply helpful | Count a positive response for the latest saved exchange |
| Rate last reply unhelpful | Count a negative response for the latest saved exchange |

“What is OneHook?”, “What is a hook?” and “Is matching optional?” use the same reviewed answers in public and member chat. Maintain these short answers alongside section 1 of OneHookClient’s `CRUX.md`.

Simple product and drafting requests can use local answers. An authenticated turn still checks authorization, rate limits, quota and any requested session. Only the [personal recommendation flow](recommendations.md) can present eligible candidates. Drafts never send a message or reserve a venue.

## Memory and check-ins

Personal chat accepts explicit instructions. The match planner also learns from feedback unless the member turns match learning off.

| Instruction | Result |
| --- | --- |
| Remember I like music | Add a supported activity |
| Remember my goal is friendship | Replace the goal |
| Remember my style is gentle | Set a tone preference for model-assisted replies |
| Enable weekly check-ins | After a week, offer a check-in during the next eligible personal request |
| Disable weekly check-ins | Stop future reminders |
| Show my memory | Show saved preferences and check-in status |
| Forget music / Forget my style / Forget my goal | Remove an individual value |
| Disable match learning / Enable match learning | Clear and pause learned match preferences or resume learning |
| Forget my memory | Clear preferences, learned signals and reminders |

The [memory store](../backend/src/agent/memory.ts) accepts enumerated choices only. The recommendation planner also stores bounded personal match signals and up to three corrective experiences. Personal preferences stay out of connection tools, matching writes and attachment turns. A member can receive a weekly prompt with a date plan, icebreaker or matching-refinement request. There are no background notifications. Concurrent edits and reminders use conditional writes.

Controls consume no daily quota and create no session messages. Ordinary personalized answers can appear in saved chat history. Clearing preferences leaves that history intact. Delete the relevant conversations to remove those copies. The service ignores expired preferences 90 days after the last preference or match-learning update. Blob cleanup is asynchronous. Account erasure covers preferences, sessions and pending actions. A submitted rating has its own [encrypted review lifecycle](feedback-and-guardrails.md). Chat content stays out of operational traces.

## Emotional support

[Support tools](../backend/src/agent/support.ts) handle simple requests for grounding, loneliness, rejection, boundaries, reflection and celebration. Explicit danger cues in the latest typed question take a local path in both chats. The response offers immediate safety steps and human support. The member path bypasses the model, daily quota, session writes and agent tools after authentication and entitlement resolution. This language check covers selected English, Hindi and Hinglish phrases. It can miss indirect wording or misinterpret context. It does not screen uploaded media or provide clinical assessment. Review examples with qualified safety reviewers before widening access.

Review references include [NIMH on helping someone at risk](https://www.nimh.nih.gov/health/publications/5-action-steps-to-help-someone-having-thoughts-of-suicide), [WHO on grounding](https://www.who.int/thailand/news/feature-stories/detail/doing-what-matters-in-times-of-stress), [NHS on loneliness](https://www.nhs.uk/mental-health/feelings-symptoms-behaviours/feelings-and-symptoms/feeling-lonely/) and [The Hotline on device safety](https://www.thehotline.org/plan-for-safety/internet-safety/).

## Conversation state and client actions

The optional `nextStep` field in the [Smithy model](../sdk/model/mr-onehook.smithy) carries the task, expiry, and suggested replies or review details. It comes from the server. No model output can directly set a code or choose an action. Clients send a suggestion only when tapped. Ignore unknown tasks and expired hints. Use the last assistant turn in the current authorized chat for short replies. Restoring a deleted session, using another member's code, and approving an older proposal must fail.

The [continuation rules](../backend/src/agent/followUp.ts) cover drafting, emotional support, reflection, common ground, date planning and product help. Memory and account controls stay out of saved transcripts. The [recommendation planner](recommendations.md) handles personal profile requests and follow-ups. Matching checks eligibility and supplies the reason for each card. A semantic match indicates relevance and cannot establish a specific interest. Profile text and location stay out of the ranking prompt.

## Boundaries

1. [contextRoutes](../backend/src/contextRoutes.ts) authenticates the user, checks the plan and translates failures into HTTP responses. [runTurn](../backend/src/agent/runTurn.ts) coordinates the domain operations. The match and requested session are loaded concurrently. Session and member data are always scoped to the authenticated subject.
2. [turnContext](../backend/src/agent/turnContext.ts) loads the current attachments concurrently and verifies Chat certificates before constructing bounded excerpts. The server enforces the current profile and message permissions. Connection text never becomes a Discover instruction.
3. [OneHookAgent](../backend/src/agent/orchestrator.ts) can answer directly, ask the model for a final answer, or execute up to three distinct permitted reads followed by one final completion. A second tool plan, an unknown read, extra arguments or a write proposal after a read fails closed. Both completions share a 12-second model deadline. Recent history fits within 16,000 serialized characters and includes only complete exchanges. The deadline excludes storage, authentication and OneHook service calls.
4. [Read tools](../backend/src/agent/capabilities.ts) receive the question plus permitted profile overlap or opt-in personal preferences. They cannot choose a member, call arbitrary URLs or use credentials. [Public references](../backend/src/knowledge/dates.ts) cover Bengaluru, Delhi, Hyderabad, London, Mumbai and virtual tours. They are curated links. Check hours, availability and prices with the venue. The [product guide](../backend/src/knowledge/product.ts) ranks up to five sections locally and shares one refresh across callers. The index excludes technical sections and refreshes after ten minutes. During an outage, cached sections expire after 24 hours.
5. The [recommendation planner](../backend/src/agent/recommendations.ts) retrieves at most five eligible profiles via an authenticated server call. Legacy confirmation codes cannot write a preference in this flow.
6. [turnStorage](../backend/src/agent/turnStorage.ts) handles opt-in sessions and file finalization. A valid request for more message context is returned once. The client can select, confirm and certify messages locally. Echo the returned `contextRequest.requestId` as the follow-up's context pointer. The UUID must match a one-use pending search with the same subject, question, match, session, flags and files, within five minutes and the requested message limit. Authorization and certificates are checked again.

## Retries

Generate a fresh UUID `Idempotency-Key` for each new turn. After a transport failure, reuse it with the identical body. A response asking for more context starts a new turn with a **new key** and the previous `contextRequest.requestId` as `contextRequestId`.

[BlobTurnJournal](../backend/src/agent/turnJournal.ts) claims a key conditionally in the [encrypted Cosmos partition](gamma-member-storage.md) in Gamma. The legacy adapter uses `aisessions/turns/`. It stores hashed references, a request digest, context-use flags/counts and outcome metadata. It stores no question, answer, certificate, file content or token. The storage lifecycle makes claims eligible for cleanup after one day. Account erasure removes them too. This guards retries during that window. There is no distributed transaction between Azure Storage and Matching.

| HTTP outcome | Client action |
| --- | --- |
| 200 on replay | Use the saved response and current session summary. No new model call, profile retrieval or quota charge occurred. |
| 409 `TURN_IN_PROGRESS` | Back off. An unfinished claim can also mean processing was interrupted after dispatch. Do not issue the action with a new key. |
| 409 `ACTION_EXPIRED_OR_USED` | The pending action is expired, mismatched or already consumed. Check the outcome before starting a new action. |
| 409 `TURN_KEY_REUSED` | A different request used this key. Fix the client key mapping. |
| 409 `TURN_ALREADY_COMPLETED` | The answer cannot be replayed, for example an unsaved or deleted turn. Refresh the session before taking further action. |

## Current public information

In gamma, try “Plan a quiet date”, “Kyoto, Japan with art tomorrow afternoon”, then “Something cheaper” in one saved chat. A region can resolve an ambiguous name. New sessions do not inherit the previous city. A city is never inferred from a member's device or match. A place lookup sends the text of the dedicated search field to OneHook's authenticated profile service. Date details stay out of autocomplete. Manual entry still works when search fails.

[Date intent](../backend/src/knowledge/dateIntent.ts) uses up to ten recent messages in the same saved session. Only the member's contiguous planning turns can supply a location or constraints. [Geography](../backend/src/knowledge/geography.ts) resolves localized names, aliases and qualifiers from the [indexed release snapshot](../backend/data/README.md). The December release has 237,748 populated places and 138,261 candidate landmarks. It has coverage gaps. Missing or ambiguous destinations trigger clarification. Type a full city and region when a suggestion is incomplete.

[Activity selection](../backend/src/knowledge/outings.ts) prioritizes explicit choices, allowed shared interests in connection chat and explicitly saved interests in personal chat. Exclusions, cost, accessibility, quiet settings, local hour and weather can change the result. Candidate landmarks are within roughly 8 km of the city centre. Their hours, accessibility, tickets and availability are unverified. A dated question can receive an attributed hourly forecast. The service does not book a venue or send an invitation.

[The forecast client](../backend/src/knowledge/forecast.ts) requests [MET Norway Locationforecast](https://api.met.no/weatherapi/locationforecast/2.0/documentation) with rounded city-centre coordinates. No message, profile, device location or member credential goes to MET. It inspects the first 52 forecast samples, validates units, rejects stale data, coalesces reads, uses response expiry, backs off during outages and reports unavailable hours. Answers attribute [GeoNames](https://www.geonames.org/) and the forecast under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

The 512-entry cache and four new requests per second limit apply per Node process. Before scaling out, enforce one aggregate limit across workers and environments against [provider terms](https://api.met.no/doc/TermsOfService). Refresh the geography snapshot through a reviewed data release. No downloads during app startup.

## Progress in a client

The [gamma guide](https://chatbot.gamma.onehook.club/guide/) is the public product chat. It uses no member token. Its [browser reader](../backend/src/static/guide/stream.mjs) works with either chat POST. The host controls authentication and retries. For a signed-in request keep using the existing ID token, body and idempotency key.

- JSON is the default. To opt into server-sent events, send exactly `Accept: text/event-stream`.
- Validate the HTTP status first. Early rejections such as invalid input or authentication still return normal HTTP errors.
- Read a sequence of `progress` events with `phase` and `elapsedMs`. Possible phases include `accepted`, `context`, `drafting`, `tools` and `saving`. Some phases can repeat.
- A `result` event contains the validated JSON response. A `failure` event contains the error and its intended HTTP status. An interrupted stream with neither outcome is ambiguous. Retry with the same key.
- Only progress is incremental. The API withholds model output until the final response passes validation. Clearing the preview aborts the browser request and drops local messages. It cannot undo a server operation.

## Extension and measurement

Implement a small `ReadTool` and register it with a description in `capabilities.ts`. Use anchored direct matching only for unambiguous requests. Add tests covering revoked permissions, ambiguous wording, the model-call count and invalid tool requests. A side effect needs its own server-side policy and a typed backend adapter. Swap the model by implementing [ChatModel](../backend/src/agent/model.ts).

The default route uses the existing Azure deployment. `AZURE_OPENAI_FAST_DEPLOYMENT` optionally selects a second deployment on that account for short first-turn personal prompts. `AZURE_OPENAI_FALLBACK_DEPLOYMENT` permits at most one fallback for selected transient provider responses across an entire turn. Both are optional and unset by default. Expired deadlines and policy or authentication failures are terminal. Use distinct deployment names. [Gamma traces](gamma-monitoring.md) capture operation timing, failure categories, retries and fallback attempts. They omit prompts, outputs and token contents.

Successful JSON responses expose `Server-Timing: turn;dur=…` in milliseconds from plan resolution through turn completion. The browser also incurs network and authentication time. The Azurite test measures local saved date turns separately. Run `npm test`, `npm run test:e2e`, `npm run test:stress` and `npm run test:browser` under `backend/`. Compare direct and model-assisted requests separately using synthetic data. Never log prompts, certificates, tokens or profile values.

## Chat shortcuts on web, iOS and Android

The composer opens a tools menu on demand. For date planning, the location field accepts a typed city or a search result. The web form also accepts plans and constraints. On iOS and Android the result becomes an editable draft. Only personal chats offer match recommendations and personal memory controls. Shared interests require a currently authorized connection.

All three clients render suggested replies and up to five profiles from `nextStep`. A tap opens the existing scrollable profile preview. Skip, open and dwell events are queued locally and sent immediately through [the authenticated receipt endpoint](recommendations.md#learning-and-privacy). Replaying a saved turn never restores a profile pass. For an interrupted saved message the web client can replay the same body once under the original idempotency key.

## Disposable gamma matchmaking check

[The lifecycle check](../scripts/gamma-matchmaking.mjs) uses the real gamma State, Matching and Mr OneHook services. It modifies both test accounts. Run it only with a fresh pair, separate from Azure’s saved regression members. Its members opt in, receive a location and preferences, like each other, unhook and request erasure of matching data. A released pair has history, so always use a fresh pair for the next successful run.

Use OneHook Identity for every registration. Never create users directly in Cognito or insert Identity records. Reserve fictional numbers only in the Mr OneHook range `+15550108600` through `+15550108699`. Check the current [OneHookBackend test allocations](https://github.com/pushpsood/OneHookBackend/blob/main/packages/e2e/README.md) and the unit and integration fixtures before each run. Stop on any overlap. Keep the roster, deletion, pipeline and local E2E pairs separate.

1. Check both numbers with Gamma Admissions. Skip any registered, closing or blocked number. Use a single-use phone-bound invite, validate it and complete the Identity registration OTP flow for each new member. Respect device proof whenever required. Stop if registration returns an existing account.
2. Exchange the Identity sign-in ticket for a session and confirm the subject matches the new registration. The [local guard](../scripts/gamma-pair.mjs) requires a verified phone in the dedicated range, an Identity-issued handle and the Gamma issuer. Both services verify the signed token.
3. Complete onboarding with synthetic adults aged 30–40, mutually compatible male and female preferences, hiking and music in both profiles and three non-personal QA images per draft. Each needs an eligible plan, an available chat-only account and no active connections. Use the audited, expiring State tier override for a temporary test plan.
4. After the run, remove temporary overrides, request both account deletions through Profile and verify erasure after the backend drain period. Matching opt-out alone leaves the account in place. The script has no AWS administrator credentials.

Supply a private file outside the checkout with mode 0600 containing a JSON array of two short-lived Cognito ID tokens in male, female order. Set `ONEHOOK_GAMMA_PAIR_FILE` to its path and run `node scripts/gamma-matchmaking.mjs` using Node 24. Never put token values in commands, source, build output or chat. Remove the file after use.

The check waits for profile propagation and a shared State match ID, checks the account review before and after opt-in, verifies chat recommendations, preview access, rejection, replay and unchanged preferences. It then uses ordinary deck passes separately to connect the pair, check a shared-interest plan and confirm denial after release. It refuses an unexpected discovery candidate and only targets the other fixture ID. A failed run requires checking that both profiles have matching off and that no test hook remains. Request account deletion for the pair even after a successful run.

Set `ONEHOOK_GAMMA_CLIENT_DIR` to an empty, private directory (0700) outside the checkout to hold the connection for up to 20 minutes. The runner creates `member0.json` and `member1.json` (0600) while paired. Use separate members or stagger suites so the 20 requests per minute per member budget is respected. Run `node scripts/gamma-conversations.mjs` in OneHookClient with Chrome installed and `ONEHOOK_GAMMA_TEST_FILE` pointing to one fixture. For Android instrumentation place the fixture in the disposable debug emulator app's private cache as `mr-gamma.json`. The test consumes and deletes that file. Create an empty `finished` file in the private directory when done. The runner removes both fixtures, releases the hook and verifies subsequent access denial.

Native client live tests run while a dedicated QA pair is connected. A separate private JSON file contains the fields `token` and `match` for one test member. Set `ONEHOOK_GAMMA_TEST_FILE` for the Android debug test or `TEST_RUNNER_ONEHOOK_GAMMA_TEST_FILE` for the iOS Gamma simulator test. Those tests use the app's generated client, verify both chat scopes and pause recommendations. The ordinary local suites skip the live tests in the absence of those files.

### Chat recommendations in gamma

Follow the [release checks](recommendations.md#release-checks). For a standalone preview test use a fresh eligible pair before connecting them. The private fixture contains the viewer token, the other QA member’s ID in `target`, and the prompt in `query`. Only a direct chat request should return cards. No location is needed on the device.
