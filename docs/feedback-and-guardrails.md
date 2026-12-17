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
| Rating | The member sees a retention notice. Either thumb submits immediately, without consuming a chat turn. Adding up to 1,000 characters is optional. A repeated submission is idempotent. A correction revises the same case. |
| Review queued | The private gamma container stores encrypted evidence under a member and exchange digest. A personal excerpt is limited to 480 question and 720 answer characters. Connection, file, memory command and urgent turns exclude the exchange text. Optional notes are still reviewed. Common contact and credential patterns are removed on a best-effort basis. |
| Session deletion | Remove the session and its associated files as usual. A submitted rating belongs to the member and the original exchange. Deleting the chat and starting a new one leaves that separate record intact. The new chat cannot use review evidence as conversation history. Account erasure removes review records too. A stale worker cannot recreate a removed record. |
| Review | A 15-second grace period allows notes. A worker scans metadata every 20 seconds after its previous sweep completes. It processes four records concurrently, claims records conditionally and limits a model call to six seconds. Positive votes without notes and cases with no text use deterministic classification. |
| Ticket | A single conditional write replaces the pending evidence with a sanitized ticket. An admin can see the event time, scope, rating, whether a note was supplied, scenario, priority, finding, synthetic reproduction and suggested implementation prompt. An admin must review the suggestion. The service never executes it. |
| Failure | Retry transient review failures with backoff. After four unsuccessful attempts or a prolonged outage, route the case to human review with a generic finding. After a storage outage the next sweep retries pending records. The container lifecycle policy bounds retention even if workers stop. |

The ticket is a reproduction aid. It does not contain the transcript, member identifiers or the original note. Reproduction steps use approved examples and may differ from the exact conversation. The finding is a hypothesis. Verify it before making a change.

## Proposed review worker migration

The [current worker](../backend/src/feedback/runtime.ts) runs in the gamma chat App Service process. The submit endpoint waits for the encrypted record to be stored. Review is asynchronous. Every running replica lists the feedback prefix and checks which records are due. A conditional lease limits duplicate review work. The next sweep starts 20 seconds after a sweep ends. When every replica stops, pending records wait for a restart.

| Option | How work starts | Trade-off |
| --- | --- | --- |
| Current in-process worker | Periodic Blob Storage listing | Reuses existing compute. Scan work grows with retained tickets and replica count. Review competes with chat and follows its release cycle. |
| Azure Queue Storage and Azure Functions Flex Consumption | A queue message identifies one pending review. The Functions runtime manages polling, retries and poison messages. | Independent scaling and bounded concurrency. Idle polling and cold starts can add delay. A recovery path is needed between storing evidence and publishing the message. |
| Event Grid and Azure Functions | Storage pushes a blob event to a subscriber. | Avoids a producer-side queue write. Our current blob is also updated for leases, corrections and tickets. The handler must suppress its own updates, deduplicate deliveries, honor the note delay and handle outages. |
| Azure Service Bus and Azure Functions | A scheduled message identifies the review. | Useful for multiple consumers, duplicate detection or ordered sessions. Adds a broker and configuration to operate. |

**Recommendation.** Start with Queue Storage and a separate Flex Consumption function for the single review consumer. Keep the chat API, current encrypted record and admin contract. The AWS equivalent is an SQS-triggered Lambda.

1. Persist the vote with a unique revision and due time. Queue only an opaque reference and revision. Exclude notes, chat text, tokens and user IDs. Use initial visibility delay for a rating without a note. A new note creates a newer revision that can run immediately.
2. Treat the pending record as a durable outbox. Recover missed queue sends and expired leases with a low-frequency reconciliation job. Do not depend on an unawaited publish in the API process. An unavailable queue must not lose an accepted vote.
3. Read the latest revision and claim it with the existing conditional write. A missing record, stale revision or completed ticket is a successful no-op. Only the owner of the lease can replace evidence with the sanitized ticket. Requeue deferred work for its due time. Keep model retry limits separate from queue transport retries.
4. Grant the worker a dedicated managed identity with only the required queue, evidence and model access. Limit concurrent model calls. Alert on oldest pending age, backlog, unclaimed records, human escalations and poison messages. Check that neither telemetry nor dead-letter payloads contain evidence.
5. In gamma, verify crashes between writes, duplicate deliveries, late notes, deletion before review, account erasure during analysis and model outages. Compare ticket latency and chat latency under load. Enable the new consumer and disable the old scanner through separate switches. Keep rollback possible against the same stored state.

See Microsoft's [queue trigger behavior](https://learn.microsoft.com/en-us/azure/azure-functions/functions-bindings-storage-queue-trigger), [delayed queue visibility](https://learn.microsoft.com/en-us/rest/api/storageservices/put-message), [Flex Consumption scaling](https://learn.microsoft.com/en-us/azure/azure-functions/flex-consumption-plan), [Event Grid retries](https://learn.microsoft.com/en-us/azure/event-grid/delivery-and-retry) and [queue comparison](https://learn.microsoft.com/en-us/azure/service-bus-messaging/service-bus-azure-and-service-bus-queues-compared-contrasted).

## Administration

The OneHook Admin route is `/onehook/gamma/_feedback`. Its backend accepts a portal ID token with the configured super-admin group and checks the portal issuer, audience, signature and expiry. A member ID token cannot list or resolve tickets. The API returns open cases in pages and uses an opaque revision handle to resolve each case. A stale handle produces HTTP 409. Refresh and review the latest ticket. Resolution records an audit event without chat text. Monitor deferred reviews, failures, fallback counts and publication delay. Storage access for portal users is unnecessary.

The shared portal has its own release approval. Publishing its code does not activate the page on the hosted portal. The feedback worker and review API start only in gamma.

## Reproduction and release

Run the SDK build, manifest check, backend suites and live checks described in [Azure Pipelines](azure-pipelines.md). The Azurite test races duplicate votes, deletes the rated chat and starts a fresh conversation before restarting two workers. It verifies that just one ticket appears and the new conversation stays unchanged. It also checks evidence removal, resolution, stale revisions and account erasure.

For a live check, set `ONEHOOK_GAMMA_TEST_FILE` and `ONEHOOK_GAMMA_OTHER_FILE` to two different mode-0600 fixture files. Each must have a short-lived gamma ID token under `token` for a disposable synthetic member and `feedbackOnly` set to true. These accounts must be safe to create and replace sessions on. Optionally set `EXPECT_REVISION` to the full release commit. Run `node scripts/gamma-feedback.mjs`. The script verifies stream framing, cross-account rejection, the admin boundary, note length, session deletion and durable acknowledgement. It does create a synthetic review ticket. Remove the fixtures and synthetic accounts after testing.

Use the same private fixture format with the web gamma journey. Native opt-in tests use `ONEHOOK_GAMMA_FEEDBACK_FILE` and an additional synthetic UUID in `match` on iOS. The Android instrumentation test consumes and removes the debug app's private `cache/mr-feedback.json`. Never use a real member or a production credential.
