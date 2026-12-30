# How Mr OneHook chooses a recommendation reply

**Decision record for personal chat on web, iOS and Android.** [PR #40](https://github.com/pushpsood/OneHookUXEnhancement/pull/40) introduced MACRS 2.0 in Gamma. See [the implementation guide](recommendations.md) for the request sequence, model limits and release checks.

## Decision

A member has skipped several hiking profiles and says “Show me more. These all feel the same.” The best next reply depends on what Matching actually returns. A fresh option with shared interests in books and coffee might be useful. If every option repeats the hiking theme, a question about a different shared activity may be more helpful. Only cards in the selected reply count as impressions.

The approach adapts the [MACRS paper](https://arxiv.org/abs/2402.01135) to OneHook. The server controls permission to retrieve profiles. Luna can select approved responders and compare their validated drafts. Sol ranks candidates that already passed eligibility checks. No model can grant itself access to profiles, change a filter or send a like.

## Architecture

```mermaid
flowchart TD
  Chat["Member in personal chat"] --> Gate["Mr.OneHook API · scope, safety, quota, idempotency"]
  Store[("Encrypted member memory in Cosmos DB")] --> Gate
  Gate -->|Stop, controls or new topic| Exit["Acknowledge, apply control or route to normal chat"]
  Gate -->|Clear single request| Roles["Server checks allowed roles and budget"]
  Gate -->|Uncertainty, mixed goals or poor outcome| Plan["Luna · reflect and choose responders"]
  Plan --> Roles
  Roles -->|Ask or chat| Text["Luna · preference editor and/or chitchat drafts"]
  Roles -->|Affirmative request only| State["AWS State · verify matching is on"]
  State --> Matching["AWS Matching · one eligible shortlist"]
  Matching --> Sol["Sol · anonymous ranking and optional exception"]
  Text --> Valid["Validate proposals in TypeScript"]
  Sol --> Valid
  Valid -->|Multiple valid proposals| Pick["Luna · choose a proposal ID"]
  Valid -->|One valid proposal| Final["Check result and commit selected act"]
  Valid -->|None| Fallback["Safe clarification or service status"]
  Pick --> Final
  Fallback --> Final
  Final --> ChatOut["One reply in chat · zero to five cards"]
  Final -->|Learning enabled| Store
  ChatOut -->|Viewer-bound pass| Preview["Existing read-only Profile preview"]
  ChatOut -.->|Feedback on next turn| Gate
```

## Choosing an action

1. **Check scope and permission.** [The coordinator](../backend/src/agent/runTurn.ts) handles safety, identity, controls, session access, quota and retry claims. The [recommendation planner](../backend/src/agent/recommendations.ts) accepts only personal text turns. A skip, dwell event or dislike alone never authorizes a new lookup. “Yes” can authorize retrieval after a permission question. Answering a question about an interest can lead to a separate confirmation.
2. **Decide which alternatives to draft.** Clear requests take the direct path. When goals compete, [Luna](../backend/src/agent/actPlanner.ts) classifies the reaction and proposes responders and advice. The server intersects these with the allowed roles. It ignores unrecognized action names.
3. **Draft in parallel.** The editor can ask one focused question. Chitchat can acknowledge frustration. If requested, both text alternatives share a model call. A separate branch checks State before requesting a single shortlist from Matching. Sol receives anonymous indexes, tags and permitted differences. Only the server can attach names, reasons, thumbnails and viewer-bound passes.
4. **Select a validated reply.** A single proposal skips the judge. Otherwise Luna sees the permitted options, anonymous summaries and short history. It returns a proposal ID and a reason code. The server ignores rewritten content or unknown IDs. A service failure stays visible. Empty results can lead to clarification. Strict requests suppress soft exceptions.
5. **Commit the selected response.** Generate interaction receipts for displayed cards only. Save permitted memories after the turn succeeds. A conditional write prevents a delayed update from overwriting a newer preference edit or restoring forgotten data.

## Two feedback loops

| Signal | Effect | Storage |
| --- | --- | --- |
| Stated preference, open, dwell or skip | Update bounded match signals when learning is enabled. A skip can change the strategy without creating an explicit dislike. | [Member memory](../backend/src/agent/matchMemory.ts) in encrypted Gamma Cosmos DB |
| Repeated rejection or lack of progress | Retain up to three corrective lessons and six recent actions for the current goal and conversation. | The same member preference record |
| Thumbs-up | Lock the rating and allow one optional note. | Member rating in the private inbox |
| Thumbs-down | Preserve the eligible snapshot and wait for the explanation or deadline. | [Encrypted evidence](feedback-resolution.md) held through investigation |

“Disable match learning” clears the learned signals and turns off the personal history boost. Saved chat history is controlled separately. A thumbnail load is neutral. Clients send card events independently of chat, with up to 15 per batch. Retried receipts cannot increase a previously recorded score. No pass or profile card is saved in the transcript.

## Cost and latency

| Example | Plan and reflection · Luna | Text drafts · Luna | Ranking · Sol | Selection · Luna | Total calls | Matching searches |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Stop with fixed acknowledgement | 0 | 0 | 0 | 0 | 0 | 0 |
| Clear profile request | 0 | 0 | 1 | 0 | 1 | 1 |
| Simple preference edit with a follow-up | 0 | 1 | 0 | 0 | 1 | 0 |
| Rejection with editor and chitchat competing | 1 | 1 | 0 | 1 | 3 | 0 |
| All three responders | 1 | 1 | 1 | 1 | 4 | 1 |

The [turn budget](../backend/src/agent/actPlanner.ts) allows 6.5 seconds for planning, retrieval, drafts and selection together. Planning can take up to 1.5 seconds. Competing drafts leave up to 1.25 seconds for selection. A single turn permits at most four model calls and one Matching request. These are upper limits. Authentication, session storage and delivery have separate costs.

## Evaluation

The [planner tests](../backend/src/__tests__/actPlanner.test.ts) use fixed synthetic shortlists to compare choices on identical requests. [Recommendation tests](../backend/src/__tests__/recommendations.test.ts) check authorization, counts, pass handling, learning and topic switches. The [release suite](../pipelines/live.test.mjs) verifies authenticated Gamma conversations with matching disabled. The [disposable pair test](../scripts/gamma-matchmaking.mjs) exercises eligible profiles and actual preview access.

For future quality evaluation, compare repeated skips, clarification answers, voluntary acceptance, empty results, pause compliance, latency and inference cost. Measure attributable mutual connections only with approved privacy controls. Dwell alone cannot establish success. No conversion lift is claimed.

### Acceptance cases

| Input and state | Expected behavior |
| --- | --- |
| Same frustrated request, fresh options vs repeated theme | The selector can change its decision using the shortlist. Losing cards produce zero impressions. |
| “I dislike hiking” after several long hiking previews | Respect the explicit correction. No profile search. |
| “Not my type” without a new request | Ask a specific question or acknowledge. No profile search. |
| “Show just one” with five eligible profiles | Deliver at most one. |
| “Stop” or a new task during recommendations | Close the recommendation flow. No card, no search. |
| Missing pass, invalid selected ID, timeout or empty result | Keep the response grounded. No fabricated profile or second search. |
| “Forget my memory” races with a delayed response | A stale update cannot revive old interests, lessons or impressions. |
