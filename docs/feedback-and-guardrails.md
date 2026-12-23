# Mr OneHook specialist routing, response checks and feedback

## Serving a turn

The HTTP layer authenticates the caller and obtains entitlements. The turn coordinator handles urgent support first, rechecks access to the connection and saved session, verifies any message certificates, and owns quota and idempotency. Only the coordinator can submit a confirmed Discover change. Member controls, memory, account checks and interest proposals use their own existing services.

[SpecialistRouter](../backend/src/agent/specialists.ts) selects a lead and a subset of the reads permitted by the coordinator. The product, support and relationship agents can answer locally. The date planner can hand off to public information for place and weather resolution. Matching can use preference and overlap reads. Open questions use a shared model adapter with the selected specialist's instructions. One synthesis round can request up to three distinct reads. The same deadline covers both completions. The general fallback has access to the original authorized read catalog. Do not give a specialist stores, credentials or a write API.

To add an agent, provide a unique ID, a mission, a read allowlist and an intent predicate. Add an optional direct handler for unambiguous requests. A delegate must be registered and cannot itself delegate. Test positive and negative routing, continuation, boundary overrides, and an attempted out-of-scope read. A new write needs a separate authorized command with idempotency, expiry and consent checks.

## Before the first byte of answer text

1. The transport emits only phase names and elapsed time while work is pending. There is no token-by-token output.
2. The Azure adapter checks prompt and completion moderation annotations, provider refusals, filter errors and the finish reason. A blocked completion cannot trigger a fallback model. Reject partial completions even when their JSON parses. The same annotation checks apply to vision extraction.
3. The orchestrator validates model JSON and its read requests. The [guard](../backend/src/agent/guardrails.ts) screens the draft, suggested actions and requested search terms. The coordinator checks the assembled reply before saving. The only exception for an all-digit confirmation code is the exact server-issued instruction on that turn.
4. The final delivery check protects both JSON and SSE, including public chat, fast replies and retries. A rejected reply loses optional suggestions, proof and follow-up fields. Restoring history checks the assistant text again.

Pattern checks for private identifiers, credentials, instruction leakage, unsafe advice and unverified links complement provider filtering. They cannot identify every possible paraphrase, language or personal detail. The regression suite includes real HTTP streams whose provider returns unsafe partial content.

Forecast replies link to MET Norway’s public documentation. City-centre coordinates stay in the forecast request. The response filter rejects query strings, fragments and untrusted hosts.

## Feedback and deletion

| Event | Stored or displayed |
| --- | --- |
| Reply | An encrypted, authenticated proof bound to the signed-in member expires after 24 hours. Reopening an authorized saved session can issue a new proof. No per-turn storage write is required for unrated, unsaved replies. |
| Rating | The first thumb is final. The member may add a single explanation of up to 1,000 characters during the next five minutes. A focused editor with a recent nonblank edit can request one two-minute extension near expiry. The server enforces the original deadline plus at most two minutes, even across devices. Repeating or changing a vote or note, extending twice or submitting late returns 409 with a specific [error code](../sdk/README.md#submitchatfeedback) and the saved rating. Use `statusOnly` to check the review without a new submission. Reopening a saved session restores the choice and the original deadline without exposing the note. |
| Thumbs up | Save a locked rating and, if supplied, a separately encrypted, redacted note. A positive rating never queues the exchange, invokes a model or opens a ticket. The member can still restore it after a refresh. |
| Thumbs down | The private gamma container stores encrypted evidence under a member and exchange digest. Eligible personal receipts preserve the redacted question and reply. The [execution snapshot](feedback-resolution.md) includes eligible earlier exchanges, the reply model’s history window, routing, model attempts and sanitized tool results. Missing history and receipt size constraints can shorten the evidence. Connection, file, memory command and urgent turns exclude the exchange text. Optional notes are still reviewed. Common contact and credential patterns are removed on a best-effort basis. |
| Session deletion | Remove the session and its associated files as usual. A submitted rating belongs to the member and the original exchange. Deleting the chat and starting a new one leaves that separate record intact. The new chat cannot use review evidence as conversation history. Account erasure removes review records too. A stale worker cannot recreate a removed record. |
| Review | Review waits until the active five- or seven-minute deadline. A note makes the review immediately eligible. A queue-triggered Azure Function claims the current revision conditionally. Luna has ten seconds to classify it. Each subsequent diagnosis call has a fourteen-second deadline. Positive votes without notes and cases with no text use deterministic classification. |
| Ticket | A conditional write publishes a sanitized ticket. The encrypted exchange remains available to the intake worker until synchronized closure. An admin can see the event time, scope, rating, whether a note was supplied, scenario, priority, finding, synthetic reproduction and suggested implementation prompt. The engineering worker operates on typed findings and synthetic tests. It never executes the text of a suggestion. |
| Failure | Retry transient review failures with backoff. After four unsuccessful attempts, route the case to human review with a generic finding. A timer republishes overdue work after a storage outage. Gamma feedback is excluded from session expiry. See [recovery and retention](feedback-resolution.md). |

The ticket is a reproduction aid. It does not contain the transcript, member identifiers or the original note. Reproduction steps use approved examples and may differ from the exact conversation. The finding is a hypothesis. Verify it before making a change.

## From a thumbs-down to a proposed fix

1. [Luna](../backend/src/feedback/reviewer.ts) assigns a finding, symptom and owners. Examples include an invented match fact, pressure after a refusal, a lost follow-up and a timeout. An exact evidence digest can link duplicate cases. Similar topic labels alone cannot merge distinct reports.
2. [Sol](../backend/src/feedback/diagnosis.ts) examines eligible excerpts, the expected behavior and a snapshot of the deployed handlers. Astra handles memory corruption, competing updates and complex matching edge cases. If Sol identifies a deeper cause, Astra gets one further pass before the worker deletes the evidence. A diagnosis cannot grant write access.
3. The [shared contract](../backend/src/feedback/reviewScope.json) restricts the model output to approved categories, code modules, test requirements and a chronological list of request and response categories. Each turn can also carry constraint categories. For example, a budget and a location become synthetic values in the replay. The engineering Function independently checks these fields. It receives no verbatim exchanges or notes.
4. [Sol or Astra](../automation/review/proposal.mjs) uses the diagnosis and pinned GitHub source to propose edits and a synthetic regression. A deep proposal must include at least three assertions. The model is asked to cover the failure, a control and a boundary or interleaving. A separate Azure job must confirm an assertion failure on the base and a pass on the candidate before opening a PR. A human reviews the result.
5. Mixed ownership goes to the owning teams. Unknown ownership, missing evidence, safety concerns, access issues or insufficient proof require investigation. No automatic patch may touch a client application, authentication, deployment or infrastructure.

## Gamma review worker

```mermaid
flowchart LR
  Clients -->|rating + proof| API
  API -->|thumbs up| Positive[(Locked positive rating)]
  API -->|thumbs down| Evidence[(Encrypted pending record)]
  Evidence -->|reference + revision| Queue[Azure Queue Storage]
  Timer[Recovery Function] -->|read overdue metadata| Evidence
  Timer -->|republish| Queue
  Queue --> Worker[Review Function]
  Worker -->|claim using ETag| Evidence
  Worker -->|classify if needed| Luna[Luna]
  Luna -->|routine| Sol[Sol]
  Luna -->|complex| Astra[Astra]
  Sol -->|escalate once if needed| Astra
  Sol -->|typed diagnosis| Worker
  Astra -->|typed diagnosis| Worker
  Worker -->|retain evidence atomically| Ticket[(Admin ticket)]
  Ticket --> Desk[OneHook Admin API]
```

[Submission](../backend/src/feedback/inbox.ts) commits the encrypted record before attempting a bounded queue write. A lost send cannot undo the rating. Only a thumbs-down takes this path. Unrated chat turns never wait for the reviewer. The [message](../backend/src/feedback/queue.ts) contains a schema version, a hashed blob path and the digest of that exact ciphertext. A note replaces the delayed revision with the combined evidence. A stale delivery exits before inference. Both queues exclude receipts, exchange text and ratings.

The [review Function](../backend/src/feedback/worker.ts) checks the current revision and acquires a 60-second conditional claim when diagnosis is enabled. Concurrent, obsolete, erased and already completed deliveries cannot publish a second ticket. A crash can repeat inference after claim expiry. Only the current ETag can commit. Classification errors schedule retries after 30, 60 and 120 seconds. The fourth failure creates a developer review ticket. Elapsed time alone cannot discard evidence. The [host](../backend/worker/host.json) separately retries failed queue deliveries after 12 seconds up to five dequeues, then moves the reference to `mr-feedback-poison`.

Every minute a monitored timer checks [evidence integrity](feedback-resolution.md), lists metadata under `feedback/` and republishes pending records overdue by at least one minute. This recovers interrupted sends and abandoned claims. It runs once across replicas and does no inference. Its listing cost grows with retained tickets. Inspect queue depth, poison messages, recovery failures, delivery delay, review attempts and human escalations. For repeated errors, check the identity, receipt key and model quota before replaying references. Never delete the receipt key to fix a worker failure. Roll the Function back using its previous verified ZIP while preserving storage and the queue.

See [queue triggers](https://learn.microsoft.com/en-us/azure/azure-functions/functions-bindings-storage-queue-trigger) and [delayed visibility](https://learn.microsoft.com/en-us/rest/api/storageservices/put-message).

## Administration

The OneHook Admin route is `/onehook/gamma/_feedback`. Its backend accepts a portal ID token with the configured super-admin group and checks the portal issuer, audience, signature and expiry. A member ID token cannot list or resolve tickets. The API returns open cases in pages and requires an opaque revision handle and a reason for manual closure. The ticket stays open while Azure Boards and any owned PR synchronize. A stale handle produces HTTP 409. Refresh and review the latest ticket. Resolution records an audit event without chat text. Monitor deferred reviews, failures, fallback counts and publication delay. Storage access for portal users is unnecessary.

The shared portal has its own release approval. Publishing its code does not activate the page on the hosted portal. The feedback worker and review API start only in gamma.

### From a ticket to a reviewed fix

The [Azure engineering workflow](../automation/review/README.md) automatically opens a private developer issue for each actionable gamma ticket. The existing one-minute timer also retries missed engineering notifications. External dependencies remain open with the required components visible in Admin and Azure Boards. Uncertain or sensitive cases go to developer investigation.

For a supported Mr. OneHook defect, the [Azure replay job](../automation/review/replay.yml) reproduces the failure with a fresh synthetic member session and freezes the turn sequence and expectations. The agent proposes a change and runs a new regression test against the original and proposed commits. A confirmed failure followed by a passing result permits a pull request. Human approval and successful validation of the current commit are mandatory before merge. The worker verifies the deployed revision, live suites and a new API replay of the same conversation against the approved merge before resolving the original report and emailing the gamma mailbox.

## Reproduction and release

Run the SDK build, manifest check, backend suites and live checks described in [Azure Pipelines](azure-pipelines.md). The Azurite test races duplicate votes, deletes the rated chat and starts a fresh conversation before restarting two workers. It verifies that just one ticket appears and the new conversation stays unchanged. It also checks evidence removal, resolution, stale revisions and account erasure.

Before a live feedback run, register the dedicated Gamma test subject on both Functions using the [fixture registry](../automation/review/README.md#gamma-feedback-provenance). The local rating scripts check the intake registry with the signed-in Azure CLI account and stop before voting if the account is missing. Register replacements before rotating fixtures. Remove temporary entries when their last pending vote has been processed. Never register a member account.

For a live check, set `ONEHOOK_GAMMA_TEST_FILE` and `ONEHOOK_GAMMA_OTHER_FILE` to two different mode-0600 fixture files. Each must have a short-lived gamma ID token under `token` for a disposable synthetic member and `feedbackOnly` set to true. These accounts must be safe to create and replace sessions on. Optionally set `EXPECT_REVISION` to the full release commit. Run `node scripts/gamma-feedback.mjs`. The script verifies stream framing, cross-account rejection, the admin boundary, note length, session deletion and durable acknowledgement. It does create a synthetic review ticket. Remove the fixtures and synthetic accounts after testing.

Use the same private fixture format with the web gamma journey. Native opt-in tests use `ONEHOOK_GAMMA_FEEDBACK_FILE` and an additional synthetic UUID in `match` on iOS. The Android instrumentation test consumes and removes the debug app's private `cache/mr-feedback.json`. Never use a real member or a production credential.

### Live fault checks for gamma

Run the following tests only with a disposable `mr-onehook-qa-` member from the gamma pool. Create a private fixture with mode 0600 containing the ID token in `token` and `feedbackOnly` set to true. Install backend dependencies and sign in to the Azure CLI. The temporary test identity needs blob read and write permission scoped to `aisessions/feedback/<base64url SHA-256 of the test subject>/` and message sender on the work queue. It needs no permission on the receipt key, session data or production. Revoke the test grants and remove the account and fixture when done.

```sh
export ONEHOOK_GAMMA_TEST_FILE=/path/to/private-fixture.json
export EXPECT_REVISION="$(git rev-parse HEAD)"  # from the deployed checkout
node scripts/gamma-feedback-queue.mjs
node scripts/gamma-feedback-queue.mjs --recovery
```

Each test accepts one vote and checks that two concurrent duplicates are rejected for the same exchange, deletes the conversation and checks for a 404. The first holds a 52-second lease on that exchange alone, verifies host redelivery with one successful claim, reinserts three copies of the event and checks the final ETag. Run against a warm host to ensure the first delivery occurs before lease expiry. The second simulates a crashed worker with an expired claim. Allow up to nine minutes for the monitored timer, queue delivery and processing. Both tests reject a worker revision different from the API revision.
