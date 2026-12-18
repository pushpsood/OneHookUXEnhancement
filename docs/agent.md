# Mr OneHook member turns

See [specialist routing, response checks and feedback](feedback-and-guardrails.md) for the gamma review lifecycle and its privacy boundaries.

The existing `POST /api/member/product-connection-chat` endpoint handles both general help and a single authorized connection. The public homepage mascot has no member tools. Clients can use the same Smithy SDK for short actions and open-ended questions.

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
| Find me someone who enjoys hiking and books | Review those interests. Search eligible profiles or explicitly save the preference |
| Preview my saved interests for Discover | Check stored interests, preview up to four supported topics and wait for explicit confirmation |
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

Controls consume no daily quota and create no session messages. Ordinary personalized answers can appear in saved chat history. Clearing preferences leaves that history intact. Delete the relevant conversations to remove those copies. The service ignores expired preferences 90 days after the last explicit update. Blob cleanup is asynchronous. Account erasure covers preferences, sessions and pending actions. A submitted rating has its own [encrypted review lifecycle](feedback-and-guardrails.md). Chat content stays out of operational traces.

## Emotional support

[Support tools](../backend/src/agent/support.ts) handle simple requests for grounding, loneliness, rejection, boundaries, reflection and celebration. Explicit danger cues in the latest typed question take a local path in both chats. The response offers immediate safety steps and human support. The member path bypasses the model, daily quota, session writes and agent tools after authentication and entitlement resolution. This language check covers selected English, Hindi and Hinglish phrases. It can miss indirect wording or misinterpret context. It does not screen uploaded media or provide clinical assessment. Review examples with qualified safety reviewers before widening access.

Review references include [NIMH on helping someone at risk](https://www.nimh.nih.gov/health/publications/5-action-steps-to-help-someone-having-thoughts-of-suicide), [WHO on grounding](https://www.who.int/thailand/news/feature-stories/detail/doing-what-matters-in-times-of-stress), [NHS on loneliness](https://www.nhs.uk/mental-health/feelings-symptoms-behaviours/feelings-and-symptoms/feeling-lonely/) and [The Hotline on device safety](https://www.thehotline.org/plan-for-safety/internet-safety/).

## Conversation state and client actions

The optional `nextStep` field in the [Smithy model](../sdk/model/mr-onehook.smithy) carries the task, expiry, and suggested replies or review details. It comes from the server. No model output can directly set a code or choose an action. Clients send a suggestion only when tapped. Ignore unknown tasks and expired hints. Use the last assistant turn in the current authorized chat for short replies. Restoring a deleted session, using another member's code, and approving an older proposal must fail.

The [continuation rules](../backend/src/agent/followUp.ts) cover drafting, emotional support, reflection, common ground, date planning and product help. Memory and account controls stay out of saved transcripts. The [interest review](../backend/src/agent/discover.ts) distinguishes replacing, adding, removing and combining. For example, after “icecreams”, “Hiking” offers “Both” or “Just hiking”. Saving requires a separate confirmation. Show profiles sends one to four terms and the normal Discover coordinates directly to Matching through authenticated `POST /matching/discover`. Matching ranks the eligible pool by cosine similarity and boosts explicit interest tags. It checks both members’ hard rules before filling a page and signs a view pass for authorized profile reads. Members without a current profile vector can match on selected tags. Similarity indicates relevance and does not prove a specific interest. Search creates no saved suggestion or preference. Normal exposure records and any chat history the member has enabled still apply. Profile text and location stay out of the chat model.

## Boundaries

1. [contextRoutes](../backend/src/contextRoutes.ts) authenticates the user, checks the plan and translates failures into HTTP responses. [runTurn](../backend/src/agent/runTurn.ts) coordinates the domain operations. The match and requested session are loaded concurrently. Session and member data are always scoped to the authenticated subject.
2. [turnContext](../backend/src/agent/turnContext.ts) loads the current attachments concurrently and verifies Chat certificates before constructing bounded excerpts. The server enforces the current profile and message permissions. Connection text never becomes a Discover instruction.
3. [OneHookAgent](../backend/src/agent/orchestrator.ts) can answer directly, ask the model for a final answer, or execute up to three distinct permitted reads followed by one final completion. A second tool plan, an unknown read, extra arguments or a write proposal after a read fails closed. Both completions share a 12-second model deadline. Recent history fits within 16,000 serialized characters and includes only complete exchanges. The deadline excludes storage, authentication and OneHook service calls.
4. [Read tools](../backend/src/agent/capabilities.ts) receive the question plus permitted profile overlap or opt-in personal preferences. They cannot choose a member, call arbitrary URLs or use credentials. [Public references](../backend/src/knowledge/dates.ts) cover Bengaluru, Delhi, Hyderabad, London, Mumbai and virtual tours. They are curated links. Check hours, availability and prices with the venue. The [product guide](../backend/src/knowledge/product.ts) ranks up to five sections locally and shares one refresh across callers. The index excludes technical sections and refreshes after ten minutes. During an outage, cached sections expire after 24 hours.
5. [Discover](../backend/src/agent/discover.ts) requires a direct personal command and a separate confirmation within five minutes. A new proposal supersedes the old one. [ActionStore](../backend/src/agent/actions.ts) binds the approval to the member and session, checks it once under a blob ETag, then the AWS client rechecks matching mode and generation. The server resolves spelling variants locally. For unfamiliar hobby phrases a bounded classifier can accept or reject the entire list. Only the member's literal terms or canonical variants can enter the preview. A one-word follow-up can revise the preview in the same saved chat. Choosing to browse without saving retires its code. Matching uses the existing signed OneHook API and member token. Only a confirmed write returns `RECORDED`. Treat `UNAVAILABLE` as an uncertain outcome and check Discover before making another request.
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

The composer opens a tools menu on demand. The location field accepts a typed city or a search result. The web form also accepts plans and constraints. On iOS and Android the result becomes an editable draft. Only personal chats offer a Discover review, saved interests and preference changes. Shared interests require a currently authorized connection.

The three clients render suggested replies and Discover review buttons from `nextStep`. Older replies can still use the exact legacy confirmation text. The server validates owner, session, expiry and matching generation. Only an explicit decision in the personal chat can change Discover. Typed commands remain available. For an interrupted saved message the web client can replay the same body once under the original idempotency key.

## Disposable gamma matchmaking check

[The lifecycle check](../scripts/gamma-matchmaking.mjs) uses the real gamma State, Matching and Mr OneHook services. It modifies both test accounts. Run it only with a fresh pair, separate from Azure’s saved regression members. Its members opt in, receive a location and preferences, like each other, unhook and request erasure of matching data. A released pair has history, so always use a fresh pair for the next successful run.

Prepare two dedicated gamma Cognito identities with usernames formed from `mr-onehook-qa-` and 26 random lowercase hexadecimal characters. Each needs an eligible plan, an available chat-only account, no active connections and a ready matching draft. Use synthetic adults aged 30–40 with mutually compatible male and female preferences, hiking and music in both profiles, and three non-personal QA images per draft. The script deliberately has no AWS administrator credentials. Account setup and final account deletion belong to the fixture owner.

Supply a private file outside the checkout with mode 0600 containing a JSON array of two short-lived Cognito ID tokens in male, female order. Set `ONEHOOK_GAMMA_PAIR_FILE` to its path and run `node scripts/gamma-matchmaking.mjs` using Node 24. Never put token values in commands, source, build output or chat. Remove the file after use.

The check waits for profile propagation and a shared State match ID, checks the account review before and after opt-in, verifies temporary search and profile access before saving, checks for unchanged preferences, verifies cancellation, cross-account denial, retry behavior, Discover attribution and receipt of a like, then checks both the shared-interest plan and denial after release. It refuses an unexpected discovery candidate and only targets the other fixture ID. A failed run requires checking that both profiles have matching off and that no test hook remains. Request account deletion for the pair even after a successful run.

Set `ONEHOOK_GAMMA_CLIENT_DIR` to an empty, private directory (0700) outside the checkout to hold the connection for up to 20 minutes. The runner creates `member0.json` and `member1.json` (0600) while paired. Use separate members or stagger suites so the 20 requests per minute per member budget is respected. Run `node scripts/gamma-conversations.mjs` in OneHookClient with Chrome installed and `ONEHOOK_GAMMA_TEST_FILE` pointing to one fixture. For Android instrumentation place the fixture in the disposable debug emulator app's private cache as `mr-gamma.json`. The test consumes and deletes that file. Create an empty `finished` file in the private directory when done. The runner removes both fixtures, releases the hook and verifies subsequent access denial.

Native client live tests run while a dedicated QA pair is connected. A separate private JSON file contains the fields `token` and `match` for one test member. Set `ONEHOOK_GAMMA_TEST_FILE` for the Android debug test or `TEST_RUNNER_ONEHOOK_GAMMA_TEST_FILE` for the iOS Gamma simulator test. Those tests use the app's generated client, verify both chat scopes and cancel a Discover preview. The ordinary local suites skip the live tests in the absence of those files.

### Temporary search in gamma

Use a separate pool of disposable, unconnected QA profiles in an isolated location. Leave the viewer’s preferences and suggestions alone. Capture both before testing. Fetch ordinary Discover, then select an eligible target outside that page. Include the idea in the target’s bio using different words from the query and leave it out of the interest tags. Wait for profile indexing. Use only synthetic members.

The search fixture is a private JSON file with `token` (short-lived ID token), `userId` (viewer), `target` (expected first profile ID), `lat`, `lon` and `query` (a natural language request). Omit `match`. Supply it to the following tests.

- Web uses `ONEHOOK_GAMMA_TEST_FILE` with `node scripts/gamma-conversations.mjs` in OneHookClient.
- iOS uses the OneHook Gamma scheme and `ONEHOOK_GAMMA_SEARCH_FILE` in the test runner environment for `MrOneHookGammaTests/testSearchWithoutSaving`.
- Android uses the debug instrumented `MrOneHookConversationTest` with a private copy at `cache/mr-gamma.json` on a disposable emulator. The test consumes that copy.

Check the viewer’s settings and suggestions again after all three tests. A pass on the QA target should remove it from another search. Disable matching, verify erasure, and remove the temporary accounts and all local fixture copies. Never put the tokens in source, command arguments or test output.
