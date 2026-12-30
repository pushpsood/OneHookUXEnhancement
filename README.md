# Mr OneHook

Mr OneHook is OneHook’s chat assistant for matchmaking, date planning, relationship conversations, emotional support and product help. This repository contains the Node.js API, the Smithy SDK, the feedback workers and their Azure infrastructure. The web and mobile apps and the AWS services that own profiles, eligibility and matching live in other repositories.

**Start here** · [Run locally](#local-development) · [API reference](#api-endpoints) · [Client SDK](sdk/README.md) · [MACRS 2.0](#macrs-20-in-personal-chat) · [Feedback and review](#feedback-and-review) · [Geography and forecasts](backend/data/README.md) · [Deployment](#deployment) · [Gamma operations](serverless/README.md)

Try the [public gamma guide](https://chatbot.gamma.onehook.club/guide/) for product questions. To test multi-turn planning, sign in and use the **same saved personal chat** for all three messages.

| Member message | What to check |
| --- | --- |
| Help me plan a date. | Mr OneHook asks for a city or town when it needs one. |
| Make it a pottery date. Don't save anything. | The active task stays date planning. The reply acknowledges pottery without creating a saved preference. |
| Pune, India | The plan uses the supplied city and the activity from the conversation. |

The client controls chat persistence through `sessionOptions`. Chat history and match learning have separate controls.

## Architecture

Use the diagrams to follow [routing](#specialist-selection-and-model-calls), [response checks](#response-checks-and-streaming), [sessions](#session-lifecycle-order), [personal memory](#personal-memory-and-deletion), [chat recommendations](#macrs-20-in-personal-chat), [identity](#trust-boundaries), [releases](#deployment) and [telemetry](#gamma-monitoring).

```mermaid
flowchart TD
  accTitle: Where a chat request goes
  Guest[Public guide] --> Public[Product chat]
  Client[Signed-in app] --> Auth[Verify member and plan]
  Auth --> Turn[Member turn coordinator]
  Public --> Local[Local answers and tools]
  Turn -->|Other tasks| Router[Specialist router]
  Turn <-->|Authorized context| AWS[OneHook services]
  Turn <-->|Encrypted conversations and memory| Store[(Gamma Cosmos DB)]
  Turn <-->|Encrypted files| Files[(Private Blob Storage)]
  Turn -->|Personal recommendations| Planner[MACRS 2.0]
  Planner -->|Check State and query Matching at most once| AWS
  Planner <-->|Plan, draft, rank and choose| Model
  Planner --> Guard
  Router --> Local
  Router --> Model[Azure OpenAI]
  Public -->|Guide and prompt| Model
  Local --> Guard[Check before delivery]
  Model --> Guard
  Guard --> Reply[Reply to the caller]
  Reply -->|Optional member rating| Feedback[Encrypted feedback inbox]
  Feedback -->|Thumbs up| Positive[Locked member rating]
  Feedback -->|Thumbs down after note or deadline| Intake[Queue and intake Function]
  Intake --> Admin[OneHook Admin ticket]
  Intake -->|Actionable| Worker[Engineering Function]
  Worker --> Boards[Azure Boards]
  Worker -->|Scoped change| Review[GitHub review and Azure Pipelines]
```

### How a member turn works

1. [Member routes](backend/src/contextRoutes.ts) authenticate the caller. The [turn coordinator](backend/src/agent/runTurn.ts) handles urgent support, validates session and match access, and manages quota, idempotency and confirmed actions. A personal turn omits `matchId`. A connection turn needs fresh authorization from OneHook.
2. The [recommendation planner](#macrs-20-in-personal-chat) handles personal profile requests before general specialist routing. The [specialist router](backend/src/agent/specialists.ts) selects product help, support, relationships, dates, public information or matching. Each specialist has a limited set of reads. Date planning can delegate to public information. Local tools answer supported requests directly.
3. For general chat inference, the [task router](backend/src/agent/chatRouting.ts) selects GPT-6.2 Sol for advice and planning or GPT-6 Luna for quick drafts, openers and product help. Urgent cues take precedence. The [orchestrator](backend/src/agent/orchestrator.ts) checks structured model output and permits up to three distinct reads before synthesis.
4. [Guardrails](backend/src/agent/guardrails.ts) check answers and suggested actions before delivery. JSON is the default. A member POST with `Accept: text/event-stream` can emit `progress` events, followed by a checked `result` or a `failure`. Progress contains phase and timing only. Clients must handle a failure event even after HTTP 200.
5. The app can continue a saved session, follow a bounded context request or offer feedback. A model response cannot save a Discover preference. See [member turns and retry behavior](docs/agent.md) and [the specialist and safety guide](docs/feedback-and-guardrails.md).

### Specialist selection and model calls

The [specialists](backend/src/agent/specialists.ts) run inside the API. The coordinator handles urgent support, member controls and personal profile requests before asking the [orchestrator](backend/src/agent/orchestrator.ts) for a general answer. This diagram follows the turns that reach it.

```mermaid
flowchart TD
  accTitle: Specialist selection and local answers
  Scope[Remove unauthorized reads] --> Simple{Simple turn?}
  Simple -->|Yes| Local[Product, support or relationship]
  Local -->|No answer| Dates[Dates may delegate to public information]
  Dates -->|No answer| Direct[Try a direct read]
  Local -->|Handled| Pick
  Dates -->|Handled| Pick
  Direct --> Pick[Resolve lead and follow-up]
  Simple -->|No| Pick
  Pick -->|Usable local answer| Checks[Check the draft]
  Pick -->|Needs a model| Reads[Scope reads to the lead]
```

A simple turn has no files, certified excerpts or context retry. Product, support and relationship handlers run first. Dates can delegate once to public information. A quick opener can require a fresh draft even when a local result exists.

The [task classifier](backend/src/agent/chatRouting.ts) also considers the question, ongoing step and whether a connection is present. Without a specialist match, the general route retains the scope-filtered reads. A model can select registered reads. Only the coordinator can authorize a write.

| Lead specialist | Registered reads within the caller’s scope |
| --- | --- |
| Product | Guide and product handlers, no model-selected reads |
| Support | `grounding`, `loneliness`, `boundaries`, `rejection`, `reflection` |
| Relationship | `checkIn`, `repair`, `opener`, `commonGround`, `boundaries`, `reflection` |
| Dates | `datePlan`, `celebration`, `opener`, `commonGround` |
| Public information | `datePlan` and the [local geography and forecast workflow](backend/data/README.md#city-time-and-forecast-decisions) |
| Matching | `preferences`, `commonGround`, `opener` |

#### When the specialist needs a model

[Model selection](backend/src/agent/model.ts) and [answer validation](backend/src/agent/memberOutput.ts) share a bounded recovery budget with the orchestrator. Provider failover or a retry uses the same allowance as a draft repair. A filter rejection cannot spend it.

```mermaid
sequenceDiagram
  accTitle: Model selection, optional tool reads and validation
  autonumber
  participant Agent as Orchestrator
  participant Model as Azure OpenAI
  participant Tools as Allowed reads
  Agent->>Agent: Classify the task
  alt Advice or planning
    Agent->>Model: Advisor deployment
  else Short draft or product help
    Agent->>Model: Quick deployment
  end
  Model-->>Agent: Structured decision
  opt Model requests permitted reads
    Agent->>Tools: One to three distinct names
    Tools-->>Agent: Local observations
    Agent->>Model: Synthesize without more tools
    Model-->>Agent: Final decision
  end
  Agent->>Agent: Validate reply or context request
  opt Eligible malformed draft and budget left
    Agent->>Model: Repair once with existing observations
    Model-->>Agent: Replacement draft
    Agent->>Agent: Validate again
  end
```

### Response checks and streaming

Read [route validation](backend/src/contextRoutes.ts), [response checks](backend/src/agent/guardrails.ts) and the [delivery channel](backend/src/agent/channel.ts) together. A progress event contains a phase and elapsed time. Only a final result can contain an answer.

```mermaid
sequenceDiagram
  accTitle: Member request checks and the two possible streaming outcomes
  autonumber
  participant Client
  participant Route as Member API
  participant Turn as Coordinator
  participant Guard as Delivery check
  Client->>Route: ID token, turn and Accept
  Route->>Route: Authenticate, rate limit and parse request
  alt Rejected before the channel opens
    Route-->>Client: HTTP error
  else Valid input
    opt Event stream requested
      Route-->>Client: progress with accepted phase
    end
    Route->>Turn: Resolve plan and run turn
    Note over Route,Turn: Progress carries no draft text
    opt Model needed
      Turn->>Turn: Check filters and schema
      Turn->>Turn: Check draft and actions
    end
    alt Answer available
      Turn-->>Route: Reply and permitted actions
      Route->>Guard: Final text and controls
      Guard-->>Route: Safe body or refusal
      Route-->>Client: JSON or result event
    else Request cannot complete
      Turn-->>Route: Typed failure
      Route-->>Client: HTTP error or failure event
    end
  end
```

After the first progress event, HTTP 200 can still end in `failure`. Treat a disconnected stream without a terminal event as incomplete. The same delivery check applies to local answers and replies restored on retry.

### Feedback and review

When the API supplies a `feedbackToken`, the member can rate that reply and optionally explain the vote. The first vote is final. The [SDK workflow](sdk/README.md#rating-an-assistant-reply) covers the explanation deadline, voting conflicts and restoring a rating.

A thumbs-up stays with the member. A thumbs-down starts review after the note arrives or its window closes. Intake binds the encrypted [execution snapshot](docs/feedback-resolution.md) to the ticket. It survives deletion of the chat until resolution. Missing evidence blocks processing and closure and triggers an alert. Account erasure separately removes member feedback.

| Stage | What must happen |
| --- | --- |
| Triage | The intake Function sends actionable reports to the [engineering worker](automation/review/README.md). Azure Boards shows the affected components. Client, AWS backend and mixed changes go to the owning developers. |
| Reproduce | A synthetic account runs the ticket’s conversation through the authenticated gamma API. A specific behavioral expectation must fail. |
| Prove the fix | The regression must fail on the base and pass on the candidate. The same conversation must pass through the compiled candidate API in isolation before publication or revision of a feedback PR. |
| Review | The GitHub App may merge its own eligible ticket PR after one authorized human approves the current commit and Azure validation passes. Drafts, worker changes and other PRs keep their normal human merge process. |
| Verify | After a successful gamma release, the worker replays the conversation against the deployed merge revision. Failure keeps the ticket open. Success allows resolution in Admin and Boards, email notification and checked branch cleanup. |

For a stalled case, start with the [review lifecycle and status checks](automation/review/README.md#review-lifecycle-in-gamma). For a failed API request, follow the [gamma monitoring guide](docs/gamma-monitoring.md).

### How to read the arrows

Solid arrows show calls and dashed arrows show returns in the sequences below. The member sequence focuses on connection context. [Session storage](#session-lifecycle-order) and [model routing](#specialist-selection-and-model-calls) also apply to personal turns.

#### Public product chat sequence

```mermaid
sequenceDiagram
  accTitle: Anonymous product chat with a local shortcut and guide fallback
  autonumber
  actor Guest
  participant API as Public API
  participant Guide as Product guide
  participant Model as Azure OpenAI
  Guest->>API: Public product question
  API->>API: Check limits and input
  alt Known or urgent answer
    API->>API: Compose a local response
  else Needs the product guide
    API->>Guide: Look up relevant sections
    opt Refresh due
      Guide->>Guide: Refresh CRUX.md from Blob Storage
    end
    Guide-->>API: Sections or unavailable
    API->>Model: Product prompt and messages
    Model-->>API: Structured reply and mood
    API->>API: Decode and check plan claims
  end
  API->>API: Check final response
  API-->>Guest: JSON or final result event
```

#### Authenticated member and local-context retry sequence

```mermaid
sequenceDiagram
  accTitle: A connection turn that needs selected messages from the device
  autonumber
  participant App
  participant Chat as OneHook Chat
  participant API as Mr OneHook
  participant State as OneHook State
  App->>API: Question and match ID
  API->>API: Validate member, request and plan
  API->>State: Request match context
  State-->>API: Scope and permissions
  API->>API: Check session and quota
  alt Enough context
    API-->>App: Checked reply
  else Need authorized excerpts
    API->>API: Bind continuation
    API-->>App: needsMoreContext and limits
    App->>App: Select local messages
    App->>Chat: Certify messages
    Chat-->>App: Signed message certificate
    App->>API: Continuation and certificate
    API->>State: Reauthorize context
    State-->>API: Current projection
    opt Key missing or rotated
      API->>Chat: Fetch certificate keys
      Chat-->>API: Verification keys
    end
    API->>API: Verify and resume once
    API->>API: Check final reply
    API-->>App: Reply and session info
  end
```

The app can also supply certified context on the first turn. For a continuation, send a fresh turn key and the original `contextRequestId` along with the certificate. [Message certificates](#message-certificates) describe the exact bytes, franking keys, purpose and expiry checks. If access changes or verification fails, the API refuses the excerpts.

#### Session lifecycle order

[Session storage](backend/src/agent/turnStorage.ts) records a completed exchange. [Restoring a session](backend/src/contextRoutes.ts) rechecks access, including the current connection permission. A feedback record has its own lifecycle.

```mermaid
stateDiagram-v2
  accTitle: Saved chat creation, restoration and removal
  [*] --> NewTurn
  NewTurn --> Temporary: Persistence off
  Temporary --> [*]: Deliver reply
  NewTurn --> Pending: Persistence requested
  Pending --> Pending: More context needed
  Pending --> Save: Final answer and eligible plan
  Save --> Stored: Make room if new and write exchange
  Stored --> Listed: Request session metadata
  Listed --> Checking: Select session ID
  Stored --> Checking: Continue by ID
  Checking --> Unavailable: No permission or scope mismatch
  Checking --> Restored: Apply plan cap and restore ratings if available
  Restored --> Save: Complete another exchange
  Stored --> Removed: Delete, expire or evict
  Removed --> [*]
  Unavailable --> [*]
```

A listed session can still fail the content check. Deleting a chat leaves submitted feedback available for review. A [member account deletion](#account-deletion-userdeleted) also removes the member’s feedback records.

All session paths first verify the member's Cognito ID token and the per-member rate limit. There is no group, scope or permission gate: every signed-in member may chat.

1. **List sessions.** Read the member’s encrypted directory in Gamma. Omit expired chats. Return scope, message counts and timestamps without content or raw match IDs.
2. **Read a session:** resolve the member's plan (a plan without a session policy gets `403 CHAT_SESSION_NOT_INCLUDED_IN_TIER`), load only the user-scoped application-readable session, verify user and scope bindings, freshly reauthorize the match only for a connection-scoped session, apply the plan's message cap, then return bounded AI turns.
3. **Delete a session.** Wait for any in-flight thumbs-down evidence write, then remove the directory entry and exchanges and clean up referenced uploads. A valid ID that is already absent also returns `204`. Account owners retain deletion access after a downgrade.
4. **Account deletion** triggers the [erasure worker](#account-deletion-userdeleted) for member-scoped storage, including submitted feedback, quota and Pro records.

Match-to-match messages never enter this lifecycle. They stay in the app's end-to-end encrypted local store and are shared only as Chat-certified, temporary excerpts for a specific request.

#### Personal memory and deletion

“Remember I like music” and “Find me someone who likes music” go to different handlers. The [memory controls](backend/src/agent/memberControls.ts) manage personal preferences separately from session history and Discover.

```mermaid
flowchart TD
  accTitle: What persists after a chat is removed
  Command[Explicit memory command] --> Scope{Personal chat?}
  Scope -->|No| Refuse[Leave preferences alone]
  Scope -->|Yes| Choice[Show, update or clear memory]
  Choice <-->|Member only| Memory[(Personal preferences)]
  Memory -->|If current| Turn[Eligible personal turn]
  Turn -->|Persistence on| Chat[(Saved conversation)]
  Delete[Delete chat] -->|Remove history| Chat
  Turn -->|Member submits rating| Feedback[(Feedback record)]
  Erase[Erase account] -->|Remove| Feedback
  Erase -->|Remove| Chat
  Erase -->|Remove| Memory
```

[Personal memory](backend/src/agent/memory.ts) can retain selected interests, a goal, response style and reminder settings. Reads ignore expired preferences. An explicit update renews the 90-day lifetime. Clearing memory leaves saved chats and Discover settings alone. [Match learning](docs/recommendations.md#learning-and-privacy) uses the same preference store.

### What Terraform Provisions

Gamma compute, workloads, scaling, estimated costs and deployment steps are in the [gamma runbook](serverless/README.md). The App Service rows below apply to the legacy deployment path. The app stack lives in `infra/main.tf`, one copy per stage (region `southindia` by default). The Entra audience has its own Terraform root in `infra/identity`. [Gamma Bicep](serverless/gamma.bicep) owns the Container App, jobs and live hostname binding. The [intake Function](infra/feedback-gamma.bicep) and [engineering worker](automation/review/resources.bicep) have separate packages and identities.

| Resource | Purpose |
|---|---|
| Resource group | `onehook-chatbot-rg` (gamma) or `onehook-chatbot-prod-rg` (prod) |
| App Service plan, Linux (`app_service_sku_name`, default `B1`) | Legacy hosting path. Gamma uses Container Apps |
| Linux web app, Node `24-lts`, system-assigned identity | Runs `npm start`; HTTPS only, TLS 1.2 minimum, health check `/health` (eviction after 5 minutes); app settings listed under [Environment variables](#environment-variables) |
| Azure OpenAI account (`S0`, local key auth disabled) | Only Entra ID tokens can call it |
| [Gamma Global Standard deployments](infra/chat-models.tf) | Luna and Sol each have 250 capacity units (250,000 TPM and 250 RPM per deployment). Astra has 50 units for escalations. [Model alerts and scaling](serverless/README.md#recommendation-capacity) are separate from API replica scaling. Global processing can take place outside India. |
| Model deployment `gpt-4o` (Standard, capacity 10) | Default vision deployment and legacy chat configuration outside the gamma router |
| Storage account (`<storage_account_name><6 random chars>`, Standard LRS) | TLS 1.2 minimum, public nested items disabled, shared-key authentication disabled |
| Private `codecontext` container | `CRUX.md`, the static product context |
| [Gamma Cosmos DB](docs/gamma-member-storage.md) | Encrypted member directory, saved exchanges, preference memory, pending actions and request journal. Recommendation memory shares the same member partition. |
| Private `aisessions` container | Encrypted attachments and feedback evidence in Gamma. The legacy adapter uses `sessions/` and `session-quotas/` for chat data. |
| Table `chatquota` (created through ARM with `azapi`) | Free plan daily message counters |
| Table `mronehookpro` (ARM, `azapi`) | Mr OneHook Pro subscriptions, charge/refund ledger, notices and the attachment allowance |
| Document Intelligence account (`FormRecognizer`, `S0`, local auth disabled; when `document_intelligence_enabled`) | Reads PDF and Office attachments |
| Speech-to-text deployment (when `openai_transcription_deployment` is set) | Transcribes audio and video attachments |
| Storage lifecycle policy | Gamma excludes `feedback/` from automatic deletion. Pending and ephemeral uploads expire after a day. Saved upload cleanup also has a 90-day upper bound. Cosmos handles active chat retention separately. |
| Role assignments | App identity: Cognitive Services OpenAI User (OpenAI account), Storage Blob Data Reader (`codecontext`), Storage Blob Data Contributor (`aisessions`), Storage Table Data Contributor (`chatquota`). Deployer principal: Storage Blob Data Contributor on the account |
| Entra app registration `aws_audience` (when `aws_federation_enabled`) | The audience of the managed-identity token that AWS trusts |
| Custom hostname binding, App Service managed certificate, SNI binding (when `custom_domain_enabled`) | `chatbot.gamma.onehook.club` / `chatbot.onehook.club` |

[Terraform outputs](infra/outputs.tf) include the stage, service URLs, storage and Pro table names, model and document endpoints, domain settings and AWS federation details. Terraform marks `custom_domain_verification_id` and `gamma_runtime_settings` as sensitive. Keep the runtime settings out of logs and tickets.

### Secrets and cost controls

- **No secrets in app settings.** The app reaches Azure OpenAI, Blob and Table Storage with its managed
  identity (`DefaultAzureCredential`); OpenAI key auth and storage shared keys are disabled. AWS credentials
  are short-lived STS credentials obtained at runtime. Azure Pipelines requests short-lived tokens from a stage-specific service connection.
- **Usage limits** apply separately from model capacity. Public chat allows
  10 requests per minute per `X-Forwarded-For` value; most member routes share 20 requests per minute per member on each replica. Feedback and attachment polling have [separate budgets](#api-endpoints); Free plan members get 10 messages per UTC day; Pro file processing has a monthly
  allowance (default Rs 400 of Azure cost) and a burst limit; JSON bodies are capped at 32 KB (256 KB for the
  chat turn, which carries message certificates), uploads at 5 MiB;
  `CRUX.md` is cached for 10 minutes. Gamma video processing uses a separate job with a three-execution limit.
---

## Who can chat: Free plan quota

Every signed-in member can chat with Mr OneHook; there is no group, scope or `context.chat` gate, and no
route answers `403` for chat access (`403` is only used for session-plan, message-policy, message-certificate and Pro-only refusals).

- **Free plan** (Must and Super, including a missing or unknown tier claim): **10 messages per UTC day**
  (`FREE_DAILY_MESSAGES` in `backend/src/chatQuota.ts`). Beyond that the route returns
  `402 {"error": "MESSAGE_LIMIT_REACHED", "remainingMessages": 0}` and the model is not called. Successful
  responses for Free members carry `remainingMessages` so the apps can show "3 left today".
- **Mr OneHook Pro** (a Pro subscription, or a membership tier that includes Pro: Infinity, from the `onehook-api-client` tier catalog):
  unlimited, still subject to the 20 requests/minute per-member limit. See [Mr OneHook Pro](docs/mr-onehook-pro.md).
- The tier is the verified token's `AUTH_TIER_CLAIM` (default `custom:subscriptionTier`), never the
  client's; an upgrade applies at the next token refresh. Tier names are parsed by `onehook-api-client`,
  which owns them. Chat responses carry `plan` (`FREE` or `PRO`).

**Storage:** Azure Table Storage table `chatquota` in the existing storage account (Terraform, created through ARM with `azapi` because the account has shared keys disabled), one row
per member (`PartitionKey` = sha256 of the member id, `RowKey` = `daily`) holding `{ day, count }`, overwritten
when the UTC day changes, so rows never grow and need no cleanup (a deleted account's rows are removed by
the [account erasure worker](#account-deletion-userdeleted)). Increments are read-then-ETag-conditional
writes (insert-if-absent for the first), retried on conflict, so concurrent messages cannot exceed the
limit. Normal local and model-assisted replies consume a slot after authorization and validation. A failure
before commit releases the reservation. A `needsMoreContext` answer also uses a message. Urgent local replies,
memory and account controls, feedback, confirmations and cancellations do not use the daily allowance. The app reaches the table with
its managed identity and a **Storage Table Data Contributor** role scoped to that one table. If the store
is unavailable, Free members get `503 CHAT_TEMPORARILY_UNAVAILABLE` (never unlimited); Pro members are
unaffected. The rows hold no message content.

## Mr OneHook "find me ..." suggestions

### MACRS 2.0 in personal chat

A signed-in member can ask “Find me someone who likes music” in a personal text turn. Web, iOS and Android send the usual member chat request. When a search is warranted, Mr OneHook checks State and calls [Matching](#internal-matching-lookup) directly. The client shows one reply in chat. It never needs to open Discover, fetch a deck, change filters or send a like.

| Member message | What the planner does | Gamma model calls |
| --- | --- | --- |
| “Find me someone who likes music” | Ask Matching once. If eligible profiles return, rank them and show up to five. | One Sol call for a valid shortlist and pass |
| “Show just one” | Carry the topic forward only in an active search and cap the response at one card. | At most one ranking call on this clear path |
| “I dislike hiking” | Record the explicit dislike when learning is enabled. The preference editor can ask a focused question. | One Luna draft on a simple edit |
| “Show me more. These all feel the same.” | Reflect on the rejection, consult relevant responders and choose one reply using the actual alternatives. | Up to three Luna calls and one Sol call |
| “Show me more date ideas” | Hand the turn to date planning without retrieving profiles. | The date planner owns this turn |
| “I would rather not see profiles” | Stop an active search and acknowledge it locally. | None |

The [planner](backend/src/agent/recommendations.ts) uses rules to check whether the member authorized a lookup. A skip, a long preview or model output alone cannot authorize one. Clear requests follow a fixed path.

For competing goals, [Luna](backend/src/agent/actPlanner.ts) selects permitted responders. The preference editor and chitchat agent can draft in one call while Sol ranks anonymous candidate indexes. When multiple valid proposals remain, Luna selects one by ID. Only the selected cards receive receipts. The planner records impressions after delivery is committed.

**Per turn**, the planner allows at most one Matching lookup and four model calls. Planning, retrieval, drafting and selection share a 6.5-second deadline. The planner never retries a model call. The deadline excludes authentication, storage and delivery. See [Gamma capacity and timing](serverless/README.md#recommendation-capacity).

### Internal Matching lookup

API Gateway verifies the SigV4 signature on `POST /matching/internal/recommendations`. Matching verifies the member ID token in `X-OneHook-Member-Token`. Matching applies stored location, reciprocal eligibility and hard filters. Sol can approve at most one profile with a soft preference difference. The card names the difference. Strict requests and fallback ranking exclude exceptions. A member can receive fewer than five cards or a question instead.

The [SDK contract](sdk/README.md#profile-cards-in-personal-chat) uses `nextStep.kind = "matches"`. This step lasts five minutes. A thumbnail may load with the viewer-bound pass. Opening the profile uses the same pass for the existing read-only preview. Cards, passes and receipts stay out of saved history. An expired result needs a fresh request.

### What the planner remembers

- **Information reflection** combines explicit likes and dislikes with open, dwell and skip events. When learning is enabled, Matching can also rank by interests shared by past connections. The planner receives no list of past partners.
- **Strategy reflection** uses outcomes such as rejection, repeated questions and disengagement to adjust the next response. Recent actions, role guidance and corrective lessons share the existing [encrypted Gamma preference record](docs/gamma-member-storage.md). The active conversation window is ten minutes. Preferences expire 90 days after the last update.
- **Member controls** include “Show my memory”, “Disable match learning”, “Enable match learning” and “Forget my memory”. Disabling learning clears learned match signals and stops the history boost. Matching eligibility still applies.

See the [decision record](docs/macrs-planner-proposal.md), [sequence and release checks](docs/recommendations.md), [planner tests](backend/src/__tests__/actPlanner.test.ts) and [follow-up tests](backend/src/__tests__/recommendations.test.ts).

### Verifying the Gamma flow

[The pair setup](scripts/gamma-pair.mjs) waits for activation and the current enrollment generation, saves preferences using `preferenceVersion` and sets the test location. Saved preferences establish readiness automatically. This setup is separate from the chat request.

[The Gamma check](scripts/gamma-matchmaking.mjs) uses two disposable members. It checks the returned card and signed preview, retries the same turn without reissuing cards, submits open and skip feedback, checks memory and verifies that Matching settings and suggestion slots stayed unchanged. The script uses the Discover deck later to set up a separate connection test.

### Service authentication

**AWS federation** uses the Entra registration managed by [infra/identity](infra/identity/main.tf).
The registration keeps v1 tokens because AWS trusts the `sts.windows.net` issuer. The application
root consumes its public `identifier_uri` through `aws_web_identity_audience`. Run
`terraform output aws_federation` in the application root to see the tenant, audience and managed
identity principal for OneHookBackend `infra/config/mr-onehook.ts`. See the
[identity lifecycle](docs/azure-pipelines.md#directory-resources).

## Account deletion (UserDeleted)

When a member deletes their account, Profile publishes `UserDeleted` (source `club.onehook.profile`,
`detail.userId`). An EventBridge rule in the OneHookBackend Matching stack delivers it to the standard SQS
queue `OneHook-Matching-<stage>-UxErasure` (SSE-SQS, visibility timeout 5 minutes, DLQ
`OneHook-Matching-<stage>-UxErasureDLQ` after 5 receives, with an alarm on the DLQ). The message body is the
EventBridge event JSON.

In gamma, a [scheduled erasure job](backend/src/computeJob.ts) uses a dedicated federated role and bounded short polls every two minutes. The legacy embedded worker uses 20-second long polling. Both use [the same handler](backend/src/uxErasureWorker.ts) for each message. It performs these steps.

1. In Gamma, the [erasure adapter](backend/src/state/runtime.ts) removes the member’s Cosmos partition, legacy Blob state and submitted feedback. Attachment cleanup covers pending, ephemeral and saved files.
2. Delete the member’s `chatquota` partition using the hex SHA-256 of the user ID.
3. Remove the subscription, kept plan, notices and allowance. Retain the charge and refund ledger for accounting using opaque identifiers.
4. Acknowledge the queue message only after all deletions succeed.

| Case | What happens |
|---|---|
| Erasure or storage failure | Message left; it is redelivered after the visibility timeout and goes to the DLQ after 5 receives (the 5th failure logs `ux_erasure.failed_final`) |
| Not JSON, or a UserDeleted without a usable `detail.userId` | Nothing erased and never deleted; its visibility is set to 0 so it is redelivered at once and reaches the DLQ within seconds, where someone looks at it |
| A well-formed event that is not a Profile UserDeleted | Nothing erased; message deleted |
| Redelivery or DLQ redrive | Harmless: erasure is idempotent |
| `SIGTERM` on the embedded worker | The pending long poll is aborted and in-flight messages finish (up to 30 s); unfinished ones are redelivered |

At most `UX_ERASURE_CONCURRENCY` (default 4, max 10) messages are processed at once: that is the receive
batch size, and the next receive waits for the batch. Logs are single-line JSON (`ux_erasure.*`) with the
SQS message id, receive count, counts and error type only: never a member id, a message body or a blob
name. The worker runs whether or not `CONTEXTUAL_AI_ENABLED` is on, because data written while the feature
was on must still be erased. It is off when `UX_ERASURE_QUEUE_URL` is empty, and stays off (with a
warning) when the URL is not an SQS queue URL or when `AZURE_STORAGE_ACCOUNT` or `AZURE_SESSION_CONTAINER`
is not set, so it never acknowledges a deletion it cannot carry out. Without `AZURE_CHAT_QUOTA_TABLE` it
runs but skips the counter rows (with a warning). A failed receive backs off from 1 s, doubling up to 60 s.

Terraform sets `UX_ERASURE_QUEUE_URL` from `ux_erasure_queue_url` in `infra/stages/<stage>.tfvars`. Take the
value from the Matching stack output `UxErasureQueueUrl`
(`https://sqs.<region>.amazonaws.com/<account>/OneHook-Matching-<stage>-UxErasure`); the role has no
`sqs:GetQueueUrl`, so the URL is configured directly. prod is empty (worker off) until the prod role and
queue exist.

## AWS federation and outbound calls

Gamma uses [one federated identity per workload](serverless/federation.py). The Matching stack’s `OneHook-MrOneHook-gamma-Role` provides the source grants. Separate roles cover the API, erasure, handover and renewals. The media job has no AWS role. Each trust checks the Entra issuer, audience and workload principal. The service reaches OneHook through the authorized APIs and queues below. It does not connect to the matching database.

### Trust boundaries

[Member authentication](backend/src/contextRoutes.ts) establishes who is asking. [Workload federation](backend/src/azureAwsCredentials.ts) gives each Azure workload its own short-lived service credentials.

```mermaid
sequenceDiagram
  accTitle: Member identity and federated service authorization in gamma
  autonumber
  participant App
  participant API as Gamma API
  participant Entra as Microsoft Entra
  participant STS as AWS STS
  participant AWS as OneHook APIs
  App->>API: Cognito ID token
  API->>API: Verify token claims
  opt Refresh AWS credentials
    API->>Entra: Workload token request
    Entra-->>API: Managed identity token
    API->>STS: AssumeRoleWithWebIdentity
    STS->>STS: Check role trust
    STS-->>API: Temporary credentials
  end
  alt Connection context
    API->>AWS: Signed State read and caller ID
    AWS-->>API: Authorized fields or refusal
  else Member requests profiles
    API->>AWS: Signed Matching read and member token
    AWS-->>API: Eligible profiles and a preview pass
  end
```

Only the member path is shown. Admin feedback uses the portal issuer and a separate super-admin check. The API uses its Azure identity directly for Azure resources.

How the backend gets credentials (`backend/src/azureAwsCredentials.ts`): when both
`ONEHOOK_DATA_API_AWS_ROLE_ARN` and `ONEHOOK_DATA_API_AWS_WEB_IDENTITY_AUDIENCE` are set, it asks the
managed identity for a token for `<audience>/.default`, calls STS `AssumeRoleWithWebIdentity` (session name
`onehook-ux-aicontext`) and caches the credentials until 5 minutes before they expire. Without them it falls
back to the default AWS Node provider chain (`fromNodeProviderChain`); if that finds no credentials,
signing fails and the affected AWS calls fail closed. Context reads can return
`CONTEXT_TEMPORARILY_UNAVAILABLE`. A failed Matching lookup cannot produce cards. Erasure reads back off. Terraform sets the audience from the managed app registration when
`aws_federation_enabled = true`.

[Internal service calls](backend/src/oneHookApiClient.ts) use the generated `onehook-api-client` and [SigV4](backend/src/sigv4Signer.ts) for `execute-api`. Use the stage’s API Gateway invoke URL so the signed host matches. The table covers these service calls. The explicit [gamma Discover review](backend/src/agent/discoveryReview.ts) separately uses the member’s token and a restricted set of read-only routes at `api.gamma.onehook.club`.

| Call | Base URL | Extra signed headers | Used for |
|---|---|---|---|
| `GET /api/ai-context/matches/{matchId}` (State, `GetAiContextMatch`) | `ONEHOOK_DATA_API_URL` | `X-OneHook-User-Id` | Connection chat and connection-session reads |
| `GET /state/internal/users/{userId}/matching` (State, `GetInternalMatchingStatus`) | `ONEHOOK_DATA_API_URL` | none | Matching-mode check before a profile search |
| `POST /matching/internal/recommendations` (Matching, `RecommendProfilesInternal`) | `ONEHOOK_MATCHING_API_URL` | `X-OneHook-Member-Token` (member's ID token) | Reading up to five profiles for personal chat |
| `GET /state/internal/users/{userId}/membership` (State, `GetInternalMembership`) | `ONEHOOK_DATA_API_URL` | none | Mr OneHook Pro: renewals, refunds, kept Pro, purchases right after a handover |
| `POST /state/internal/users/{userId}/mr-onehook-pro-handovers/{activationId}/confirmation` (State, `ConfirmMrOneHookProHandover`) | `ONEHOOK_DATA_API_URL` | none | Confirming the membership's Pro handover |
| `GET /chat/message-certificates/keys` (Chat, `GetMessageCertificateKeys`) | `ONEHOOK_CHAT_API_URL` | none | The JWKS that verifies message certificates; not called when `MESSAGE_CERTIFICATE_JWKS` is set |

`GetMessageCertificateKeys` is called like the others, through the generated operation
(`api.getMessageCertificateKeys({})` in `backend/src/messageCertificates.ts`); the contract test checks that
the scan finds it there and that it is `auth: iam` at `GET /chat/message-certificates/keys`.

**SDK version.** The backend pins `onehook-api-client` **3.0.0** in `backend/package.json`. The operation was introduced in 2.10.0.

Calls time out after `ONEHOOK_DATA_API_TIMEOUT_MS` (3000 ms). The contract test
`backend/src/__tests__/apiContract.test.ts` checks that every outbound call is an `auth: iam` operation in
the Smithy-generated manifest `backend/src/generated/apiManifest.ts` and is signed.

The workload roles divide the following permissions.

| Permission | Resource | Used for |
|---|---|---|
| `execute-api:Invoke` | State `GET /api/ai-context/matches/*` | AI context for a connection chat |
| `execute-api:Invoke` | State `GET /state/internal/users/*/matching` | Matching-mode check before a profile search |
| `execute-api:Invoke` | Matching `POST /matching/internal/recommendations` | Reading up to five profiles for personal chat |
| `execute-api:Invoke` | Chat `GET /chat/message-certificates/keys` | Verifying message certificates (unless `MESSAGE_CERTIFICATE_JWKS` is set) |
| `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:ChangeMessageVisibility`, `sqs:GetQueueAttributes` | `OneHook-Matching-<stage>-UxErasure` | Account deletion |
| `execute-api:Invoke` | State `GET /state/internal/users/*/membership`, `POST /state/internal/users/*/mr-onehook-pro-handovers/*/confirmation` | Mr OneHook Pro (see [Mr OneHook Pro](docs/mr-onehook-pro.md)) |
| `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:ChangeMessageVisibility`, `sqs:GetQueueAttributes` | `OneHook-Matching-<stage>-MrOneHookEntitlements` | The membership's Pro handover |

Gamma uses [separate Azure identities](serverless/access.py) for the API and jobs. Erasure can clean up sessions, quota and Pro data. The API cannot consume the erasure queue.

[Gamma settings](infra/stages/gamma.tfvars) configure the State, Matching and Chat dependencies, federation and queue URLs together with [Terraform defaults](infra/variables.tf). Gamma uses the Chat certificate key route. A failure to retrieve or validate keys prevents use of the supplied excerpts. [Production settings](infra/stages/prod.tfvars) leave AWS federation and member features disabled.

## Local Development

### Prerequisites

- Node.js 24 for the API and its built-in SQLite support. Use Java 21 and Maven for the SDK build, plus Yarn Classic to compile the generated client.
- Azure CLI (`az login`) when exercising real Azure integrations with `DefaultAzureCredential`
- Terraform 1.9+ for infrastructure validation

### Setup

```bash
# From the repository root
npm --prefix sdk run build
npm --prefix sdk test
npm --prefix sdk run manifest:check-sync

cd backend
npm ci
npm test      # build, unit and contract tests
npm run test:e2e
npm run test:stress
npm run test:browser  # local Chrome required

# Optional .env file (loaded with dotenv). CONTEXTUAL_AI_ENABLED defaults to false in code, so only
# /health and the public chat work until the auth and data-API values are set.
npm run dev   # uses the geography database created by the build
npm run build && npm start   # node dist/index.js
```

Keep install scripts enabled during `npm ci` in `backend/`. The video tests use the executable downloaded by `ffmpeg-static`. If a restored dependency cache is missing that binary, run `npm rebuild ffmpeg-static` from `backend/` and rerun `npm test`.

The local suites use test doubles and Azurite. The SDK build downloads dependencies. The API build verifies the [geography snapshot](backend/data/README.md) and creates a local SQLite index. For the engineering worker, run `npm --prefix automation/review ci --ignore-scripts` and `npm --prefix automation/review test` from the repository root.

`backend/src/__tests__/apiContract.test.ts` checks:

- the Express routes against this repo's model: `backend/src/generated/mrOneHookApiManifest.ts` and
  `backend/src/__tests__/contract/MrOneHookService.openapi.json`, both written by `npm --prefix sdk run
  manifest:sync`. When the SDK has been built (CI builds it first), one test also requires the OpenAPI copy
  to equal the build;
- the outbound calls against the OneHook backend's manifest, `backend/src/generated/apiManifest.ts`
  (regenerate in OneHookBackend with `npm --prefix packages/api-models run build && npm run api:sync`);
- the response bodies against the OpenAPI copy.

`backend/src/__tests__/modelSourceOfTruth.test.ts` fails the build on a hand-written type that duplicates
a generated wire model. This service's own request and response types come from
`backend/src/generated/mrOneHookModels.ts` (rendered from the MrOneHookService OpenAPI by
`sdk/scripts/server-models.mjs` and written by `manifest:sync`, with no runtime dependencies), and the
backend types it calls come from `onehook-api-client`. Code derives from them (`Partial<...>`, `Pick`,
`Omit`) instead of restating them. The scanner (`contract/modelScan.ts`) uses the TypeScript 5 compiler API
through the `typescript-api` dev dependency, because TypeScript 7, which builds this package, has no JS
API; `npm run build` therefore calls `node_modules/typescript/bin/tsc` directly.

### Environment Variables

"Terraform" is the value `infra/main.tf` sets as an app setting; "code default" is what the backend uses
when the variable is absent.

| Variable | Description | Code default | Terraform |
|---|---|---|---|
| `AZURE_OPENAI_ENDPOINT` | Azure OpenAI resource URL | none (required) | OpenAI account endpoint |
| `ONEHOOK_ADVISOR_MODEL`, `ONEHOOK_QUICK_MODEL` | Paired gamma text settings | Legacy routing if both are absent | `gpt-6.2-sol`, `gpt-6-luna` |
| `ONEHOOK_TRIAGE_MODEL` | Required for the gamma intake Function | none | `gpt-6-luna` |
| `AZURE_OPENAI_DEPLOYMENT` | Legacy chat and default vision model | `gpt-4o` (with a warning) | `openai_deployment_name` (`gpt-4o`) |
| `AZURE_STORAGE_ACCOUNT` | Storage account name (Blob and Table) | none; without it the product context falls back to a one-line default text | generated account name |
| `AZURE_STORAGE_CONTAINER` | Product-context container | `codecontext` | `codecontext` |
| `PORT` | HTTP port | `8080` | Container Apps targets the API port |
| `CORS_ALLOWED_ORIGINS` | Comma-separated exact browser origins, applied to every route. Empty means the `cors` default (any origin) | empty | `cors_allowed_origins` |
| `CONTEXTUAL_AI_ENABLED` | Turns on the member routes | `false` | `contextual_ai_enabled`: variable default `true`, prod.tfvars `false` |
| `AUTH_ISSUER` | Exact `iss` of the Cognito ID token | none | variable default is the gamma pool `https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_7cHT1Kxr6`; prod.tfvars empty |
| `AUTH_AUDIENCE` | Exact `aud` of the ID token (the Cognito app client id) | none | variable default `4h10ahqrnoqt7755cofj2dq9eo`; prod.tfvars empty |
| `AUTH_JWKS_URI` | HTTPS JWKS URL of the pool | none | gamma pool JWKS; prod.tfvars empty |
| `AUTH_ALLOWED_ALGORITHMS` | Comma-separated asymmetric JWT algorithms (RS/PS/ES 256-512; others ignored) | `RS256` | not set |
| `AUTH_TIER_CLAIM` | Token claim holding the membership tier; may be `cognito:groups` | `custom:subscriptionTier` | `custom:subscriptionTier` |
| `AZURE_CHAT_QUOTA_TABLE` | Table for the free-tier daily counters. Without it free members get `503 CHAT_TEMPORARILY_UNAVAILABLE` | none | `chatquota` |
| `ONEHOOK_DATA_API_URL` | State `execute-api` invoke URL with stage (AI context and matching status) | none | `onehook_data_api_url`: variable default `https://n74oye7v0i.execute-api.ap-south-1.amazonaws.com/prod`; prod.tfvars empty |
| `ONEHOOK_MATCHING_API_URL` | Matching `execute-api` invoke URL with stage. Empty disables profile retrieval | empty | gamma `https://lrzxqy7y1g.execute-api.ap-south-1.amazonaws.com/gamma`; prod empty |
| `ONEHOOK_CHAT_API_URL` | Chat `execute-api` invoke URL with stage; the message-certificate keys are fetched from it (SigV4, cached 10 minutes, refetched once for an unknown `kid`) | empty | `onehook_chat_api_url`: empty until the Chat key route is deployed |
| `MESSAGE_CERTIFICATE_JWKS` | The message-certificate verifying keys as a JWKS (JSON, public keys only); when set, used instead of fetching. Without it and without `ONEHOOK_CHAT_API_URL`, requests that carry certificates get `503` | empty | `message_certificate_jwks`: empty |
| `ONEHOOK_DATA_API_AWS_REGION` | SigV4 region (falls back to `AWS_REGION`) | none | `ap-south-1` |
| `ONEHOOK_DATA_API_AWS_SERVICE` | SigV4 service name | `execute-api` | not set |
| `ONEHOOK_DATA_API_AWS_ROLE_ARN` | `OneHook-MrOneHook-<stage>-Role` ARN | empty (ambient AWS provider chain) | gamma role ARN; prod empty |
| `ONEHOOK_DATA_API_AWS_WEB_IDENTITY_AUDIENCE` | Entra audience (identifier URI) for the managed-identity token | empty | the managed app registration's URI when `aws_federation_enabled`; otherwise empty |
| `ONEHOOK_DATA_API_TIMEOUT_MS` | Timeout of each AWS HTTP call (250-30000) | `3000` | not set |
| `ONEHOOK_GAMMA_HYBRID` | Container Apps sets `v1` for the Gamma API, media and erasure jobs. See [storage setup](docs/gamma-member-storage.md). | unset | [Gamma only](serverless/gamma.bicep) |
| `AZURE_SESSION_CONTAINER` | Private AI-session container (also needed by the erasure worker) | none | `aisessions` |
| `CONTEXT_MAX_INPUT_CHARACTERS` | Maximum question length, and the length each certified message is trimmed to (100-16000) | `4000` | not set |
| `EPHEMERAL_CONTEXT_MAX_MESSAGES` | Maximum certified messages per request, across its certificates (1-30) | `30` | `30` |
| `EPHEMERAL_CONTEXT_MAX_CHARACTERS` | Total characters the certified messages are trimmed to, shared fairly (500-50000) | `12000` | `12000` |
| `CONTEXT_REQUEST_MAX_MESSAGES` | Maximum messages Mr OneHook may ask the app to find (1-20) | `8` | `8` |
| `CHAT_SESSION_STORAGE_ENABLED` | Enables saved AI sessions | `false` | `chat_session_storage_enabled`: variable default `true`, prod.tfvars `false` |
| `CHAT_SESSION_PLAN_POLICIES` | JSON map of plan (`free`, `pro`) to `{enabled, maxSessions, maxMessages, retentionDays}`. The old `CHAT_SESSION_TIER_POLICIES` is ignored (with a warning) | `{}` | from `chat_session_plan_policies` (free 1 session, pro 3) |
| `ONEHOOK_STAGE` | Stage name; the fake payment provider is refused unless it is set and not `prod` | empty | `stage` |
| `MR_ONEHOOK_PRO_ENABLED` | Turns on the Pro routes (`/api/member/mr-onehook-pro`) | `false` | `mr_onehook_pro_enabled` (gamma `true`) |
| `AZURE_PRO_TABLE` | Table for Pro subscriptions, ledger, notices and the attachment allowance | none | `mronehookpro` |
| `MR_ONEHOOK_PRO_PRICES` | `{"monthly": paise, "yearly": paise}` | Rs 799 / Rs 5,999 | `mr_onehook_pro_prices` |
| `MR_ONEHOOK_PRO_PAYMENT_PROVIDER` | `none` or `fake` (moves no money; refused in prod) | `none` | gamma `fake`, prod `none` |
| `MR_ONEHOOK_PRO_RENEWAL_INTERVAL_MS` | How often the renewal job runs (10 s to 1 h). It finds due rows through the table's `due:<YYYYMMDDHH>` index, not a full scan | `300000` | not set |
| `MR_ONEHOOK_ENTITLEMENT_QUEUE_URL` | SQS queue of the membership's Pro handover events; empty keeps the worker off | empty | `mr_onehook_entitlement_queue_url` (empty until OneHookBackend creates it) |
| `CHAT_ATTACHMENTS_ENABLED` | Pro attachments | `false` | `chat_attachments_enabled` (gamma `true`) |
| `ATTACHMENT_MONTHLY_BUDGET_MINOR` | `{"subscription": paise, "membership": paise}` of Azure cost per member per month | Rs 400 each | `attachment_monthly_budget_minor` |
| `ATTACHMENT_COST_RATES` | Paise per million input/output tokens, per transcribed minute, per document page | list prices at Rs 84/USD | not set |
| `ATTACHMENT_BURST_FILES`, `ATTACHMENT_BURST_WINDOW_MS` | Burst limit | 10 per 600000 ms | not set |
| `AZURE_OPENAI_VISION_DEPLOYMENT`, `AZURE_OPENAI_VISION_API_VERSION` | Image reading | the chat deployment, `2024-10-21` | not set |
| `AZURE_OPENAI_TRANSCRIPTION_DEPLOYMENT`, `AZURE_OPENAI_TRANSCRIPTION_ENDPOINT`, `AZURE_OPENAI_TRANSCRIPTION_API_VERSION` | Audio and video; empty deployment turns them off | empty, the OpenAI endpoint, `2025-04-01-preview` | from `openai_transcription_deployment` (null by default) |
| `AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT` | PDF and Office files; empty turns them off (HEIC photos are converted to JPEG on the server and do not need it) | empty | the Document Intelligence account when `document_intelligence_enabled` |
| `ATTACHMENT_MAX_DOCUMENT_PAGES` | Pages read per document (1-500) | `50` | not set |
| `FFMPEG_PATH` | ffmpeg for video keyframes; empty uses the bundled `ffmpeg-static`. Without any ffmpeg a video is read from its sound | bundled | not set |
| `CHAT_SESSION_MAX_RETENTION_DAYS` | Retention hard cap (1-365) | `90` | `90` |
| `UX_ERASURE_QUEUE_URL` | SQS queue `OneHook-Matching-<stage>-UxErasure`; empty turns the erasure worker off | empty | gamma queue URL; prod empty |
| `UX_ERASURE_CONCURRENCY` | Erasure messages processed at once (1-10) | `4` | not set |

Integer settings outside their range fall back to the default. The member routes are "ready" only when
`CONTEXTUAL_AI_ENABLED=true` and `AUTH_ISSUER`, `AUTH_AUDIENCE`, `AUTH_JWKS_URI`, `CORS_ALLOWED_ORIGINS`,
`ONEHOOK_DATA_API_URL`, `AZURE_STORAGE_ACCOUNT`, `AZURE_SESSION_CONTAINER` and
`ONEHOOK_DATA_API_AWS_REGION` are all set; otherwise they answer `503 CONTEXT_NOT_CONFIGURED` and the
startup log lists what is missing. Terraform also sets `WEBSITES_ENABLE_APP_SERVICE_STORAGE=false` and
`SCM_DO_BUILD_DURING_DEPLOYMENT=false`. None of these values is a secret.

---

## The Mr OneHook SDK (`onehook-mr-onehook-client`)

`sdk/` builds the npm package that every client of this API uses (OneHookClient today). It is the only
place the API is defined:

| Path | Contents |
|---|---|
| `sdk/model/mr-onehook.smithy` | The `MrOneHookService` model (routes, bodies, errors; `@auth([])` on the public routes) |
| `sdk/smithy-build.json`, `sdk/pom.xml` | `smithy build` through Maven (Java 21): the OpenAPI and the TypeScript client |
| `sdk/README.md` | Package README for npm (`onehook-mr-onehook-client`), copied into `sdk/build/package/README.md` |
| `sdk/scripts/assemble.mjs` | Assembles `sdk/build/package`: the client at the root, `./manifest` (route manifest), `./manifest/Manifest.swift` / `.kt`, `./openapi/*`, and `README.md` |
| `sdk/scripts/verify-readme.mjs` | Build-time check verifying `README.md` covers all operations, exports, models, enums, errors, and compiles all TypeScript examples |
| `sdk/scripts/manifest.mjs` | `npm run manifest:sync` / `manifest:check-sync`: this repo's committed copies (the backend's OpenAPI copy, `mrOneHookApiManifest.ts` and `mrOneHookModels.ts`) |
| `sdk/test/package.test.mjs` | Paths, Bearer token on member routes, none on public routes, the manifest, tarball contents |
| `sdk/test/readme.test.mjs` | Build-time documentation completeness tests and negative drift checks |

```bash
cd sdk
npm run build                # smithy build + assemble + compile -> build/package
npm test                     # package tests
npm run manifest:sync        # refresh the committed copies after a model change
```

`.github/workflows/sdk.yml` builds and tests it on pull requests and, on `main`, sets the version in
`sdk/package.json` from what changed (`sdk/scripts/api-compat.mjs`: breaking = major, addition = minor, else patch; the 2.x line starts with this check), publishes the built package directory (`./build/package`, avoiding `EPRIVATE` errors) with npm OIDC
trusted publishing, and tags `sdk-v<version>` (published as `onehook-mr-onehook-client@1.0.1`). One-time setup:
register the repository and `sdk.yml` as a trusted publisher of `onehook-mr-onehook-client` on npmjs.com.
`azure-pipelines.yml` also builds the SDK before the backend tests, so the server is always checked against the
model it publishes.

Changing the API: edit `sdk/model/mr-onehook.smithy`, implement the route in `backend/`, run
`npm --prefix sdk run build && npm --prefix sdk run manifest:sync`, and commit the copies. After the
package is published, OneHookPlatform bumps `onehook-mr-onehook-client` in its `api-versions.json` and runs
`node scripts/sync-api-specs.mjs`, which pulls the OpenAPI and the Swift / Kotlin manifests from that
version. Nothing in this repo writes into OneHookPlatform.

## API Endpoints

The [Smithy service](sdk/model/mr-onehook.smithy) defines **18 operations**. Two are public, 15 require a member identity and one requires a portal super-admin. See the [SDK operation table](sdk/README.md#overview-table) for command names and success codes. The routes are registered in
`backend/src/app.ts` (`/health`, public chat), `backend/src/contextRoutes.ts` (member chat, sessions and feedback),
`backend/src/attachmentRoutes.ts` and `backend/src/proRoutes.ts`. Member
routes take the member's **Cognito ID token** as `Authorization: Bearer <token>`. Errors are
`{"error": "<CODE or message>"}`, plus `requestId` on the member chat route.

| Method | Path | Authentication | Description |
|---|---|---|---|
| `GET` | `/health` | None | `{"status": "ok", "timestamp": "..."}` |
| `POST` | `/api/public/product-chat` | None | Anonymous product questions; accepts `{ messages, userDemographics, honeypot }` and cannot access private context |
| `POST` | `/api/member/product-connection-chat` | Member ID token | Personal or authorized connection turn with optional saved session, certified excerpts and Pro files |
| `POST` | `/api/member/product-connection-chat/recommendation-events` | Cognito | Acknowledge up to 15 card reactions, subject to 60 requests per minute per member per replica. No chat turn or quota charge. |
| `POST` | `/api/member/product-connection-chat/feedback` | Member ID token | Rate a reply, add one optional note, request a typing extension or read the current rating |
| `POST` | `/api/admin/mr-onehook/feedback` | Portal super-admin ID token | List gamma tickets, resume an eligible investigation or resolve a specific revision |
| `GET` | `/api/member/product-connection-chat/sessions` | Member ID token | List the caller's retained AI-session metadata, newest first |
| `GET` | `/api/member/product-connection-chat/sessions/:sessionId` | Member ID token, a plan with sessions | Read one own AI session; connection sessions receive a fresh match authorization check |
| `DELETE` | `/api/member/product-connection-chat/sessions/:sessionId` | Member ID token | Delete one own retained AI session and its files, including after downgrade |
| `POST` | `/api/member/product-connection-chat/attachments` | Member ID token, Pro | Upload one raw file (5 MiB) for a later turn; `202 PROCESSING` |
| `GET` | `/api/member/product-connection-chat/attachments/:attachmentId` | Member ID token | An attachment's status (60 requests/minute of its own) |
| `GET` | `/api/member/product-connection-chat/attachments/:attachmentId/content` | Member ID token | The bytes of the member's own upload |
| `GET` | `/api/member/mr-onehook-pro` | Member ID token | Plan, Pro subscription, offers, limits, notices |
| `POST` | `/api/member/mr-onehook-pro/subscription` | Member ID token, `Idempotency-Key` | Buy Pro |
| `PUT` | `/api/member/mr-onehook-pro/subscription/auto-renew` | Member ID token | Turn auto-renewal off or on |
| `PUT` | `/api/member/mr-onehook-pro/continuation` | Member ID token, `Idempotency-Key` | Keep Pro after the membership that includes it ends |
| `DELETE` | `/api/member/mr-onehook-pro/continuation` | Member ID token | Withdraw "Keep Pro" before it starts |
| `DELETE` | `/api/member/mr-onehook-pro/notices/:noticeId` | Member ID token | Dismiss a notice |

Shared behaviour: JSON bodies over 32 KB (256 KB on the chat turn) get `413`, malformed JSON `400`, unknown paths
`404 {"error": "Endpoint not found."}`, unexpected errors `500`. While `CONTEXTUAL_AI_ENABLED` is false
every member route answers `404 ENDPOINT_NOT_FOUND`; while it is true but required settings are missing,
`503 CONTEXT_NOT_CONFIGURED`. Most member routes share 20 requests per minute per member on each replica. Feedback has a separate 20-request budget and attachment status polling allows 60. Exceeding a budget returns `429 RATE_LIMITED`. A missing bearer token is `401 AUTH_REQUIRED`; a token that fails verification is
`401 INVALID_ACCESS_TOKEN`.

### How member tokens are verified

`backend/src/auth.ts` verifies the bearer token with `jose` against the remote JWKS at `AUTH_JWKS_URI`
(cached by `jose`, refetched on an unknown key id): signature, exact `iss` = `AUTH_ISSUER`, exact `aud` =
`AUTH_AUDIENCE`, expiry with 5 s clock tolerance, an algorithm from `AUTH_ALLOWED_ALGORITHMS`, and a
non-empty `sub` of at most 256 characters. `aud` is the Cognito app client id, which is a claim of the
**ID token** (the web client sends `session.tokens.idToken`). The `sub` is the member id for everything
else; the tier comes from the `AUTH_TIER_CLAIM` claim. Scopes and roles in the token are read but not
enforced.

### Public product chat contract

```json
{
  "messages": [
    { "role": "user", "content": "What is OneHook?" }
  ],
  "userDemographics": {
    "gender": "optional",
    "sexualPreference": "optional"
  }
}
```

This route has no authentication or session persistence and can use only static product context
(`CRUX.md`). Simple product questions can use reviewed answers immediately. Otherwise the backend prepends a system prompt for "the OneHook Alien Mascot", which answers only
business, onboarding and value-proposition questions and declines low-level technical questions, then
passes up to 12 text messages from the visitor and assistant. The last message must be from the user.
Client-supplied system messages are rejected. A successful response is structured as:

```json
{
  "reply": "...",
  "mood": "Happy"
}
```

`mood` is one of `Happy`, `Neutral`, `Thinking`, `Sad`, `Excited`. Errors: `400` for a missing `messages`
array or a model refusal, `403` for a non-empty `honeypot`, `429` for more than 10 requests per minute per
`X-Forwarded-For` value or a rate-limited model, `503` for other model errors, `500` otherwise (including a
model reply that is not valid JSON with a valid mood).

### Member product and connection chat contract

For a new personal conversation, post the following JSON with a member ID token and a fresh `Idempotency-Key` UUID.

```json
{
  "message": "Help me plan a date.",
  "sessionOptions": { "persist": true }
}
```

Continue with `sessionOptions.sessionId` from the response. Send a new key for each new turn. A retry after a transport error uses the **same key and identical body**. An answer to `needsMoreContext` is a new request with its own key and the original `contextRequest.requestId` in `contextRequestId`. See [retry outcomes](docs/agent.md#retries) for interrupted, completed and conflicting requests.

For a connection retry, substitute the actual match ID, request ID and certificates in this example.

```json
{
  "matchId": "opaque-match-id",
  "message": "What did they say earlier about travelling?",
  "contextRequestId": "optional-uuid-returned-by-needsMoreContext",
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

The caller must not send a user ID, profile, or participant list. Identity comes only from the verified token. `message` is required (at most `CONTEXT_MAX_INPUT_CHARACTERS`). It may be empty only with attachments. For a connection request the service reads the authorized projection using the following signed call. files sent without text become the turn "Please look at the attached files.", which is also what the saved session shows; `contextOptions.includeProfile` and `includeMessageHistory` default to `true`. Omit `matchId` for a product-only question; that mode does not call the match/profile API and cannot include `ephemeralMessageContext`. Include `matchId` only when authorized connection context is wanted. `ephemeralMessageContext.certificates` holds 1 to 8 Chat message certificates; plain-text excerpts are not accepted. The backend verifies every certificate ([Message certificates](#message-certificates)), then builds the excerpts from the certified items and trims them to the budgets; it treats their text as untrusted conversation data and never writes it to AI sessions, logs, or Blob Storage. `contextRequestId` must identify a pending search for this member, match, session, original question, context settings and files. It expires after five minutes and can be used once. For connection requests the backend calls:

```http
GET {ONEHOOK_DATA_API_URL}/api/ai-context/matches/{matchId}
Authorization: AWS4-HMAC-SHA256 ...
X-OneHook-User-Id: <verified-token-subject>
```

The authoritative service must return an active match, bind `requestingUser.id` to that subject, provide only AI-visible profile fields, and return `contextPolicy.profileAllowed`, `contextPolicy.messageHistoryAllowed`, and `contextPolicy.policyVersion`. A block, unmatch, missing consent, or membership failure must be enforced by that service; the AI backend also verifies the returned binding and status. A `403`/`404` from State, a different `matchId`, a status other than `active` or a different `requestingUser.id` gives `404 MATCH_NOT_AVAILABLE`; any other failure gives `503 CONTEXT_TEMPORARILY_UNAVAILABLE`. Only allowlisted profile fields are kept, trimmed (text to 100 or 1000 characters, lists to 25 items of 100 characters). Certificates with a match whose `messageHistoryAllowed` is false give `403 MESSAGE_CONTEXT_NOT_ALLOWED`.

### Message certificates

`backend/src/messageCertificates.ts` accepts a certificate only when all of these hold; any failure is
`403 MESSAGE_CERTIFICATE_INVALID` (the app certifies again once, then shows an error):

| Check | Rule |
|---|---|
| Format | Compact JWS (three base64url segments of JSON objects), at most 256 KiB |
| Header | `alg` is `ES256` (nothing else, never `none`), `typ` `JWT` if present, no `crit`, `kid` names a key of the JWKS |
| Signature | ECDSA P-256 / SHA-256 over `header.payload`, 64-byte JOSE `r || s`, verified with `node:crypto` |
| Claims | `iss` starts with `onehook-chat-`, `aud` is `mr-onehook`, `purpose` is `mr_onehook`, `sub` is the signed-in member, `matchId` is the request's `matchId` |
| Time | `exp` in the future and `iat` not, with 60 s of clock skew; `exp - iat` at most 15 minutes |
| Items | 1 or more per certificate; at most `EPHEMERAL_CONTEXT_MAX_MESSAGES` (30) across the `ephemeralMessageContext` certificates and at most 30 unique messages together with `attachmentCertificates`; no `messageId` twice within a list, and a message in both lists certified identically; each has `messageId`, `sentAt` (epoch ms, not after `iat`), `sender` (`self` / `match`), `kind` (`text`, `photo`, `video`, `voice_note`, `file`, `attachment`, `location`, `live_location`, `contact`, `unsupported`) and `text`; `attachment` only on a file kind, with a 43-character base64url `sha256` |

The verifying keys come from `MESSAGE_CERTIFICATE_JWKS` when set, else from Chat's IAM-only
`GET {ONEHOOK_CHAT_API_URL}/chat/message-certificates/keys` (SigV4, cached for 10 minutes, fetched again once
for an unknown `kid`, at most every 30 s; a failed refresh keeps the cached keys). When no keys can be loaded
the chat route answers `503 CONTEXT_TEMPORARILY_UNAVAILABLE` (the upload route never verifies certificates).
The excerpts are built from the items: `speaker` = `sender`,
`sentAt` as ISO-8601, `text` trimmed. Each is cut to `CONTEXT_MAX_INPUT_CHARACTERS` (4,000) and all of them to
`EPHEMERAL_CONTEXT_MAX_CHARACTERS` (12,000), shared fairly: short messages keep all of their text and the long
ones share the rest equally; a cut one is marked `truncated` in the prompt. Certified text is never refused
for its length. Certificates and message texts are never logged; a refusal logs only its reason (for example
`EXPIRED` or `SUBJECT`).

**Match-chat files are bound at the chat turn.** The upload (`X-Attachment-Match-Id` and
`X-Attachment-Message-Id`, both or neither; no certificate header, since a long caption pushed it past Node's
16 KiB header limit) stores the bytes' SHA-256 and the message id on the attachment record, with no sender.
The chat turn binds every match-chat id in `attachmentIds` (`agent/turnContext.ts`): it needs a verified item for
the recorded message from `attachmentCertificates` (1 to 3 certificates; needs `matchId` and `attachmentIds`)
or `ephemeralMessageContext.certificates`, else `403 MESSAGE_CERTIFICATE_INVALID`; the item must be a file
kind whose `attachment.sha256` equals the recorded hash, else `400 ATTACHMENT_HASH_MISMATCH`. The sender comes
from the item, and a partner's file needs `messageHistoryAllowed` and `includeMessageHistory`
(`403 MESSAGE_CONTEXT_NOT_ALLOWED`). Items from `attachmentCertificates` bind files only and never become
excerpts, so a member's own file works where message history is not allowed. Each turn binds again (a
`needsMoreContext` retry included); nothing about the sender is stored.

State sends `displayName` from the member's chat profile. The matching-profile fields (`pronouns`, `bio`, `interests`, `communicationPreferences`, `relationshipGoals`) are optional: State includes them only when both members' matching profiles are ACTIVE (chat-only profiles). The backend applies the same rule again on receipt and when assembling the prompt: matching fields are used only when both participants carry some, otherwise both are reduced to their display names. Absent fields are never filled in, and the prompt tells the model not to guess them.

When the supplied context is insufficient, the member API may return a bounded local-search request instead of guessing:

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

The app searches and decrypts locally, optionally asks the user to confirm the selected excerpts, then retries with `contextRequestId` and `ephemeralMessageContext`. The backend does not persist a clarification exchange that only requests more context. `contextRequest.requestId` is this response's `requestId`. The model's request is validated (1-8 search terms of at most 80 characters, ISO dates in order, `maxMessages` from 1 to `CONTEXT_REQUEST_MAX_MESSAGES`); an invalid one makes the request fail with `503`. For a product-only question a `needsMoreContext` answer is reduced to `reply` and `mood`.

The member prompt treats product information, profile fields, prior turns and certified excerpts as untrusted data. The server owns the action and feedback fields. `contextUsed` summarizes which sources contributed without exposing their contents. A chargeable Free turn may include `remainingMessages`. A saved turn includes `session`.

This shortened example shows a follow-up that keeps pottery as the activity while asking for a location. Render only current, unexpired `nextStep` choices. A `feedbackToken`, when supplied, belongs to this answer and member.

```json
{
  "reply": "You asked for pottery. Which city or town should I use? You can include the region, time and anything you want to avoid.",
  "mood": "Neutral",
  "contextUsed": {
    "profile": false,
    "match": false,
    "messageHistory": false,
    "messageCount": 0,
    "chatSession": true,
    "sessionMessageCount": 2
  },
  "requestId": "58e28c4b-d564-47d6-af9e-d9885c68c0ad",
  "nextStep": { "kind": "datePlan", "expiresAt": "2026-12-19T12:05:00.000Z" },
  "session": {
    "sessionId": "5c653b30-4335-4102-86af-d5bf5aa23493",
    "updatedAt": "2026-12-19T12:00:00.000Z",
    "expiresAt": "2027-01-18T12:00:00.000Z",
    "messageCount": 4
  }
}
```

Chat error codes (with `requestId` once the request has passed authentication and the rate limit): `400 INVALID_CONTEXTUAL_CHAT_REQUEST`, `ATTACHMENT_NOT_USABLE`, `ATTACHMENT_HASH_MISMATCH` (a match-chat file's certified hash is not the uploaded file's); `401 AUTH_REQUIRED`,
`INVALID_ACCESS_TOKEN`; `402 MESSAGE_LIMIT_REACHED`; `403 PRO_REQUIRED` (attachments), `CHAT_SESSION_NOT_INCLUDED_IN_TIER`,
`MESSAGE_CONTEXT_NOT_ALLOWED`, `MESSAGE_CERTIFICATE_INVALID`; `404 MATCH_NOT_AVAILABLE`, `CHAT_SESSION_NOT_FOUND`, `ENDPOINT_NOT_FOUND`;
`409 CHAT_SESSION_LIMIT_REACHED`; `429 RATE_LIMITED`, `AI_RATE_LIMITED`; `503 CONTEXT_NOT_CONFIGURED`,
`CHAT_SESSION_STORAGE_NOT_CONFIGURED`, `CHAT_TEMPORARILY_UNAVAILABLE`, `CONTEXT_TEMPORARILY_UNAVAILABLE`.
The session routes use `CHAT_SESSION_NOT_FOUND`, `CHAT_SESSION_NOT_INCLUDED_IN_TIER`,
`CHAT_SESSION_STORAGE_NOT_CONFIGURED` and `CHAT_SESSION_STORAGE_TEMPORARILY_UNAVAILABLE`.

### Plan-based chat sessions

Session persistence is independent from contextual message-history collection. It works only when the member routes are ready, `CHAT_SESSION_STORAGE_ENABLED=true` and at least one valid plan policy is configured; otherwise a request with `sessionOptions.persist` gets `503 CHAT_SESSION_STORAGE_NOT_CONFIGURED`. The plan is never accepted from the request body: it comes from the verified ID token's tier (signature, issuer, audience and expiry checked) and, for a Pro subscription, the `mronehookpro` table.

By default the backend reads `custom:subscriptionTier`. Tier values are parsed by `onehook-api-client` (`Must`, `Super`, `Infinity`, any case); a string claim with an unknown value is treated as Must and logged as `UnknownSubscriptionTier`. To use Cognito groups, configure `AUTH_TIER_CLAIM=cognito:groups`; the highest tier among the groups is used. A plan without a policy cannot create, continue, or read session content (`403 CHAT_SESSION_NOT_INCLUDED_IN_TIER`).

The Terraform default `chat_session_plan_policies` (also what gamma uses):

```json
{
  "free": { "enabled": true, "maxSessions": 1, "maxMessages": 50, "retentionDays": 30 },
  "pro":  { "enabled": true, "maxSessions": 3, "maxMessages": 50, "retentionDays": 30 }
}
```

`CHAT_SESSION_PLAN_POLICIES` is that compact JSON; Terraform builds it from the `chat_session_plan_policies` map with snake-case limit fields. Keys that are not a plan, `enabled` other than `true`, and limits outside the backend safety bounds (1-100 sessions, 2-200 messages per session, 1 to `CHAT_SESSION_MAX_RETENTION_DAYS` days) are ignored. `maxMessages` is how many recent turns a session keeps and sends to the model (rounded down to an even number), not a sending limit.

Persistence is opt-in per request. Set `sessionOptions.persist=true` without a `sessionId` to create a session; the response returns `session.sessionId`. Supply that UUID on a later request to continue it (a `sessionId` implies persistence). Use a new UUID `Idempotency-Key` for each turn, including a context follow-up. Reuse it only for an identical transport retry. With session storage configured, the [turn journal](docs/agent.md#retries) records a digest and result metadata even for an unsaved turn. Conversation text is saved only with opt-in persistence.

When a new session would exceed the plan's `maxSessions` (Free: a second session; Pro: a fourth), the least recently active session(s) are deleted right before the new one is saved, and the response lists them in `evictedSessionIds`. A failed model call or a `needsMoreContext` answer deletes nothing. A session the member deleted has already freed its slot. After a downgrade, older sessions can still be continued, and the next new session trims down to the cap. `sessionOptions.replaceLeastRecent` is accepted and ignored. `409 CHAT_SESSION_LIMIT_REACHED` is now only the rare case where concurrent requests keep filling the last slot; retry it.

Session listing returns non-content metadata and a non-identifying scope instead of a raw match ID:

```json
{
  "sessions": [
    {
      "sessionId": "uuid",
      "scope": "product",
      "createdAt": "2026-09-29T00:00:00.000Z",
      "updatedAt": "2026-09-29T00:05:00.000Z",
      "expiresAt": "2026-10-29T00:05:00.000Z",
      "messageCount": 4
    }
  ]
}
```

`GET .../sessions/:sessionId` returns `{"session": {sessionId, matchId?, createdAt, updatedAt, expiresAt, messages: [{role, content, createdAt}]}}` for the eligible owner, limited to the tier's `maxMessages`; connection-scoped reads first reauthorize the match, and a match that is no longer visible gives `404 CHAT_SESSION_NOT_FOUND`. `DELETE .../sessions/:sessionId` returns `204` and remains available to the authenticated owner after a tier downgrade.

Gamma stores active chats in [serverless Cosmos DB](docs/gamma-member-storage.md). The directory and individual exchange documents share one member partition. A conditional transaction updates ordering, enforces the plan limit and writes the new exchange. Restoring connection content requires fresh match authorization. Clients can list and delete their own chats after a downgrade.

The application encrypts chat state with AES-256-GCM. Private Blob Storage holds separately encrypted attachment bytes and metadata. The API reads keys through its managed identity. Expired sessions are unavailable immediately. A periodic sweep removes expired inactive conversations. The older Blob adapter is available for a controlled offline rollback.

### Client integration contract

On relaunch, list the current member’s sessions, restore the selected ID and render the returned history, including any saved `rating` on assistant messages. Keep only the latest unexpired choices active. Starting another saved session instead can evict the conversation the member wanted to reopen. See [SDK session handling](sdk/README.md#saved-chat-sessions--lru-eviction).

The iOS client (`OneHookPlatform/ios/OneHook/Core/Services/MrOneHookService.swift`), the Android client (`OneHookPlatform/android/app/src/main/java/club/onehook/android/api/MrOneHookClient.kt`) and the web client (`OneHookClient/src/lib/mr-onehook.ts` and `mr-onehook-contract.ts`) call these routes on `chatbot.<stage>.onehook.club` (`https://chatbot.onehook.club` for prod) with the member's Cognito ID token as the bearer token. Each client owns its locally decrypted match history.

The web client treats these responses as terminal states rather than transient errors: `402 MESSAGE_LIMIT_REACHED` (daily limit reached), `401 AUTH_REQUIRED` / `INVALID_ACCESS_TOKEN` (sign in again), and `404 ENDPOINT_NOT_FOUND` / `503 CONTEXT_NOT_CONFIGURED` (feature not available in this environment). `403` is not an availability gate.

For a match-aware question, the client should:

1. Decrypt and search only the selected match locally; offer only verifiable messages (their commitment matched on receipt).
2. Start with a small recent window, then add a few older messages matching the user's words/date range.
3. Enforce the server-advertised `maxMessages` (and at most 30 messages) before upload.
4. Optionally show the selected messages and ask the user to confirm.
5. Certify them with the Chat service (`CertifyMessages`, `purpose: mr_onehook`) and send only the returned certificates; never send the user's permanent message key. On `403 RESTRICTED_BY_PARTNER` offer to continue with the member's own messages only.
6. Retry with `contextRequestId` (and new certificates) when Mr OneHook returns `needsMoreContext`.
7. On `403 MESSAGE_CERTIFICATE_INVALID` certify again once, then show an error.
8. Keep match messages and certificates out of client analytics and crash logs.

UX Enhancement reauthorizes the match, verifies the certificates, uses the certified messages only for that model request, and discards them. It does not provide a message-ingestion endpoint and does not maintain a match-message copy in Azure.

[`CONTEXTUAL_AI_IMPLEMENTATION_PLAN.md`](./CONTEXTUAL_AI_IMPLEMENTATION_PLAN.md) records the original design, consent and rollout plan. It predates the current code in places: it still describes access tokens with a `context.chat` permission, a `custom:tier` claim and an `ONEHOOK_DATA_API_SCOPE` OAuth scope, none of which the backend uses now. Its section 11 rollout tests and section 12 dependencies are plans, not a record of completed work.

## Activation status

**gamma** (`infra/stages/gamma.tfvars` plus variable defaults): member routes on (`contextual_ai_enabled` default `true`), session storage on, gamma Cognito pool, AWS federation on, Matching URL and the erasure worker configured.

**Production** is disabled for this rollout. The [production configuration](infra/stages/prod.tfvars) turns off member routes and session storage. The hostname and settings describe the intended target and do not establish that a site is running. A future, separately approved enablement would require the following work.

1. Deploy the prod OneHook AWS backend (Cognito pool, State AI-context API, Matching).
2. Add a `prod` entry to OneHookBackend `infra/config/mr-onehook.ts` with the `aws_federation` output of a separately authorized prod apply with the correct stage-specific `aws_web_identity_audience` and `aws_federation_enabled = true`, then deploy the Matching stack so `OneHook-MrOneHook-prod-Role` and `OneHook-Matching-prod-UxErasure` exist.
3. Fill `auth_issuer`, `auth_audience`, `auth_jwks_uri`, `onehook_data_api_url` (State `execute-api` URL), `onehook_data_api_aws_role_arn`, `onehook_matching_api_url` and `ux_erasure_queue_url` in `prod.tfvars` from the `OneHook-*-prod` outputs. Never point prod at the gamma Cognito pool.
4. Upload `CRUX.md` to the prod storage account's `codecontext` container (see [Cross-repo dependency](#cross-repo-dependency-onehookclient-context)).
5. Set `contextual_ai_enabled = true`, and `chat_session_storage_enabled = true` when the plan policies are reviewed, then review the Terraform plan. Mr OneHook Pro (`mr_onehook_pro_enabled`, `chat_attachments_enabled`) needs a real payment provider before prod; the fake one is refused there.

---

## Deployment

GitHub hosts source and reviews. Azure Pipelines builds and verifies gamma. Choose the pipeline by the files or event involved.

| Pipeline | Trigger and responsibility |
| --- | --- |
| [1 · API and intake](https://dev.azure.com/onehookclub/OneHook/_build?definitionId=1) | [GitHub main path filters](azure-pipelines.yml) include `backend/`, `sdk/`, `serverless/`, `infra/`, `pipelines/` and the root YAML. Validation builds and tests without deployment. Normal releases deploy to gamma and rerun checks against the shipped code. |
| [2 · Product guide](https://dev.azure.com/onehookclub/OneHook/_build?definitionId=2) | Publishes OneHookClient’s `CRUX.md` to the gamma product context container. |
| [3 · Conversation replay](https://dev.azure.com/onehookclub/OneHook/_build?definitionId=3) | The worker queues a [signed-in API replay](automation/review/replay.yml) for a specific ticket, script and deployed revision. |
| [4 · Feedback worker](https://dev.azure.com/onehookclub/OneHook/_build?definitionId=4) | [Validates and packages](automation/review/verify.yml) changes to `automation/review/` or the shared `reviewScope.json` on main. For a ticket candidate it also proves the regression and runs the isolated API conversation. Publishing the worker ZIP is a separate gamma operation. |

### From a GitHub commit to gamma

The [root pipeline](azure-pipelines.yml) and [stage template](pipelines/stage.yml) separate validation from deployment. A pull request requires human review. The feedback worker explicitly queues validation for eligible PRs. Pipeline 1 has `pr: none`.

```mermaid
flowchart TD
  accTitle: Azure release choices and gamma checks
  PR[Ticket PR] --> Validate[Validate current commit in Azure]
  Validate -->|Green and approved by human| Merge[Merge to main]
  Merge -->|Matching path| Build[Build and test release]
  Main[Other eligible main pushes] --> Build
  Manual[Explicit release on main] --> Build
  Build -->|Trusted build passed| Gamma[Check plan and deploy gamma]
  Gamma --> Live[Verify revision and live API]
  Live --> Retest[Repeat packaged suites]
  Retest --> Traces[Check gamma traces]
  Traces -->|Normal release| Done[Finish in gamma]
  Traces -.->|Production requested| Prod{Access and approval?}
  Prod -->|Access disabled| Blocked[Stop at gate]
  Prod -.->|Both required| Stage[Configured production stage]
```

A failed live check fails the release even when the repeat suites pass. A worker-only change follows [pipeline 4 and a separate Function deployment](serverless/README.md#verify-a-feedback-worker-release). For a ticket fix, the [final replay](automation/review/README.md#proving-a-conversation-before-review) must also pass before resolution.

The [release suites](pipelines/test.sh) include unit, contract, integration and stress tests. [Path rules](pipelines/test_reports.py) decide whether to include the standalone Chrome guide tests. Feedback replay uses the API on hosted Linux and requires no mobile build. A worker-only merge can advance `main` while the API’s `X-OneHook-Revision` stays on the last API release.

The [SDK workflow](.github/workflows/sdk.yml) remains on GitHub for npm publication. Editing the SDK README triggers Azure validation and the Gamma release. Documentation alone does not publish an npm version. Automatic releases stop at gamma. Production requires a separate release choice, service connection access and manual approval.

See [deployment setup and recovery](docs/azure-pipelines.md) and the [gamma compute runbook](serverless/README.md).

## Cross-Repo Dependency: OneHookClient Context

[OneHookClient](https://github.com/pushpsood/OneHookClient/blob/main/CRUX.md) owns the product guide.
When `CRUX.md` changes on GitHub `main`, a signed webhook starts the
[gamma context pipeline](https://dev.azure.com/onehookclub/OneHook/_build?definitionId=2).
It uses the `onehook-client-crux-gamma` federated service connection to publish and verify
`onehookstorageag8rob/codecontext/CRUX.md`. Its storage permissions cover only that blob.
The pipeline has no production target and requires no GitHub Actions secrets.

The chatbot reads the guide with its own managed identity. It refreshes the index
after ten minutes and uses a warm copy during brief outages. After 24 hours without a successful
refresh it supplies an explicit guide-unavailable instruction.

Terraform must create the gamma account and container before the first upload. If storage changes,
keep the app settings, publisher destination and storage permissions aligned. See the
[publication and recovery guide](https://github.com/pushpsood/OneHookClient#publishing-mr-onehook-product-context-to-gamma)
for verification steps.

---

## Rollback

Use a storage-compatible image. Before reverting the storage adapter, follow the [offline encrypted export procedure](docs/gamma-member-storage.md#offline-rollback). Never route current data to a pre-encryption image.

Revert the affected change on GitHub and let the [Azure pipeline](docs/azure-pipelines.md) test and
deploy the corrected revision. Review any Terraform differences separately. A replacement or delete
requires operator review and is blocked by the deployment script.

## Monitoring & Logging

For a failed gamma member turn, check the live test report for the HTTP status, request ID
and `X-OneHook-Failure` phase. A successful upstream HTTP status alone cannot show whether
the model returned a usable answer. The phase identifies a failed dependency or output check
without logging the prompt, the draft or the member's identity.

Member chat validates each model decision before using it. An unrecognized mood defaults
to `Neutral`. The agent can regenerate an unreadable draft once within the same 12-second
model deadline. Regeneration and provider failover share a single recovery attempt. Neither
path reruns the member request, tool reads, preference writes or quota accounting. A refusal
or a rejected action never triggers regeneration. The live gamma check sends three independent
draft requests and fails if any one fails.

### Gamma monitoring

The [tracer](backend/src/telemetry.ts) records fixed operation names, timing, revision and outcomes. The [alert rules](infra/alerts-gamma.bicep) also monitor ingress independently of application traces.

```mermaid
flowchart TD
  accTitle: From a failed member turn or background job to an investigation
  Request[API request] --> Trace[Server trace ID]
  Trace --> Children[Tool, model and storage spans]
  Job[Compute job or feedback intake] --> Spans[Redacted spans]
  Children --> Spans
  Spans --> Batch[Bounded batch export]
  Batch --> Rule[Azure Monitor collection rule]
  Rule --> Table[(MrOneHookTrace_CL)]
  Table --> Logs[Failure, degradation and heartbeat rules]
  Ingress[Container Apps ingress] --> Errors[5xx metric alert]
  Logs --> Action[Gamma email action group]
  Errors --> Action
  Action --> Investigate[Inspect incident time and revision]
  Investigate --> Query[Follow trace ID and parent spans]
  Table --> Query
```

Inspect the parent outcome as well as the first failing child. A successful retry can recover a model call. An HTTP 200 stream can still end in a logical failure.

Follow [the monitoring runbook](docs/gamma-monitoring.md) for redacted traces, individual job executions, Container Apps metrics, and email alerts. Use [the compute runbook](serverless/README.md) to check replica scale, deployed versions and job health.

### Health Check

The gamma readiness probe and deployment probe call `/health`. Additional [release checks](docs/azure-pipelines.md#test-coverage)
verify the revision header, AWS, storage and Azure OpenAI in gamma.

### Traces and alerts

[Azure Monitor](infra/monitor-gamma.bicep) ingests redacted spans into the Log Analytics table `MrOneHookTrace_CL`. Use `X-OneHook-Trace-Id` to correlate the API, model and worker steps. For streaming calls, check the final event and logical outcome even when HTTP returned 200. [Gamma alerts](infra/alerts-gamma.bicep) notify the configured action group. Keep conversation text, tokens, certificates and identifiers out of incident reports.

---

## Troubleshooting

### Workload identity login

Compare the exact issuer and subject on the stage's Azure DevOps service connection with the federated
credential on the corresponding Entra application. See the [runbook](docs/azure-pipelines.md).

## Terraform State

Terraform uses the AzureRM backend in `infra/main.tf`: resource group `onehook-tfstate-rg`, storage account `onehooktfstate4x`, container `tfstate`, `use_oidc = true`. The key comes from `infra/stages/<stage>.backend.hcl` (`terraform.tfstate` for gamma, `prod.terraform.tfstate` for prod). Those state resources must already exist before `terraform init`; this configuration does not create them.

---

## Third-party software

- **ffmpeg** (video keyframes; how to try them: [docs/mr-onehook-pro.md](docs/mr-onehook-pro.md#trying-video-keyframes-in-gamma)) comes from the `ffmpeg-static` package: an unmodified ffmpeg 6.0 build under
  GPL-3.0-or-later (see `node_modules/ffmpeg-static/ffmpeg.LICENSE` and `ffmpeg.README`, which link the source).
  The backend only runs it as a separate program on the server; it is not linked into our code and not
  shipped to members' devices. Changing or redistributing the binary would bring the GPL's source-code duties.
- **libheif** (HEIC photos converted to JPEG for the vision model, `backend/src/heicImage.ts`) comes from the
  `libheif-js` 1.23.5 package: an unmodified Emscripten (WebAssembly) build of libheif under **LGPL-3.0**
  (`package.json` `"license": "LGPL-3.0"`; see `node_modules/libheif-js/LICENSE` and
  `node_modules/libheif-js/libheif-wasm/LICENSE`; source at https://github.com/catdad-experiments/libheif-js,
  built from https://github.com/strukturag/libheif). It is loaded through `heic-decode` 2.1.0 (ISC, per its
  `package.json`), runs only on the server in a worker thread (`backend/src/heicWorker.ts`) and is never shipped
  to members' devices. This follows the same policy as ffmpeg above: used unmodified, on the server. The
  LGPL's duties (letting recipients relink or replace the library, and providing its source or a written offer)
  apply only if this service is redistributed (for example, handing someone the built package or a container
  image); then ship `node_modules/libheif-js` as its own replaceable package with its licence and point at its
  source. Changing libheif itself would also bring the duty to publish those changes.
- **jpeg-js** 0.4.4 (encodes the converted JPEG) is under **BSD-3-Clause** (`package.json`; copyright and terms
  in `node_modules/jpeg-js/LICENSE`, Copyright (c) 2014 Eugene Ware). A redistribution must keep that notice.

## Project Structure

```text
OneHookUXEnhancement/
├── azure-pipelines.yml                # GitHub main → build → gamma. Production is opt-in.
├── pipelines/                         # API release, testing, trace checks and Terraform plan filter
├── automation/review/                 # Ticket state machine, GitHub App, proof and API replay runners
├── serverless/                        # Gamma Container Apps, jobs, identities, image and release scripts
├── .github/workflows/sdk.yml          # Publish the generated client to npm
├── docs/agent.md                      # Capability registry and retry semantics
├── docs/azure-pipelines.md            # Connection and deployment runbook
├── backend/
│   ├── src/
│   │   ├── index.ts                   # Wires Azure/AWS clients, product-context cache, erasure worker; listens; SIGTERM shutdown
│   │   ├── app.ts                     # Express app: CORS, JSON limit, /health, public chat, member router, 404/error handlers
│   │   ├── auth.ts                    # Cognito ID-token verification (jose, JWKS) and tier resolution
│   │   ├── contextConfig.ts           # Member-route and session configuration from env
│   │   ├── contextRoutes.ts           # Member chat and session routes
│   │   ├── contextTypes.ts            # Request parsing and validation
│   │   ├── contextPrompt.ts           # Member system prompt and model-response parsing
│   │   ├── chatQuota.ts               # Free plan daily counters (Table chatquota)
│   │   ├── agent/                     # Turn lifecycle, specialists, guardrails and recommendation planning
│   │   ├── feedback/                  # Rating receipts, intake Function, diagnosis and Admin API
│   │   ├── telemetry.ts               # Redacted request and dependency spans
│   │   ├── static/guide/              # Gamma-only product guide and browser stream reader
│   │   ├── knowledge/                 # Product guide index and reviewed public references
│   │   ├── memberRouting.ts           # Shared member-route helpers: rate limit, idempotency key, plan resolution
│   │   ├── proSubscriptionService.ts  # Mr OneHook Pro: plan, purchase, renewals, refunds, handover, kept plan
│   │   ├── proStore.ts                # Pro table (Table mronehookpro), ETag-conditional documents
│   │   ├── proPayments.ts             # Payment provider interface (StoreKit-shaped) and the fake provider
│   │   ├── proRoutes.ts               # /api/member/mr-onehook-pro routes
│   │   ├── proHandoverWorker.ts       # Membership Pro handover SQS consumer; the renewal job scheduler
│   │   ├── membershipDirectory.ts     # What Pro needs from State (fails closed until State provides it)
│   │   ├── attachmentRoutes.ts        # Attachment upload, status and content routes
│   │   ├── attachmentTypes.ts         # File type from the bytes (incl. Office ZIP directory checks)
│   │   ├── attachmentStore.ts         # Attachment blobs (pending, ephemeral, saved)
│   │   ├── attachmentProcessor.ts     # Extraction, cost metering, background processing queue
│   │   ├── attachmentAi.ts            # Azure vision, transcription and Document Intelligence readers
│   │   ├── attachmentUsage.ts         # Monthly processing allowance and burst limit
│   │   ├── oneHookDataClient.ts       # State AI-context client (SigV4)
│   │   ├── state/                     # Encrypted Gamma chat state, migration and offline export
│   │   ├── plaintextChatSessionStore.ts # Shared chat types and the legacy Blob adapter
│   │   ├── matchingStatusClient.ts    # State matching-mode read before a profile search
│   │   ├── matchingSuggestionClient.ts # Legacy recorder, disabled in personal chat
│   │   ├── sigv4Signer.ts             # SigV4 signing for execute-api
│   │   ├── azureAwsCredentials.ts     # Managed identity token -> STS AssumeRoleWithWebIdentity
│   │   ├── uxErasureWorker.ts         # UserDeleted SQS consumer: erases AI sessions, attachments, counters and Pro rows
│   │   ├── generated/apiManifest.ts   # Generated from OneHookBackend Smithy models; do not edit
│   │   ├── generated/mrOneHookApiManifest.ts # Generated from sdk/model; do not edit
│   │   ├── generated/mrOneHookModels.ts      # Request/response types generated from sdk/model; do not edit
│   │   └── __tests__/                 # node:test suite, incl. contract/ (route and outbound-call scan, vendored OpenAPI) and e2e/
│   ├── data/                          # GeoNames snapshot, digest and refresh instructions
│   ├── scripts/e2e.mjs                # npm run test:e2e: the e2e/ tests on Azurite (in-memory Azure Storage)
│   ├── package.json
│   └── tsconfig.json
├── sdk/                               # MrOneHookService model + the onehook-mr-onehook-client npm package
│   ├── README.md                      # Package README published to npm
│   ├── model/mr-onehook.smithy
│   ├── scripts/                       # assemble.mjs (package), manifest.mjs (route manifest + copies), verify-readme.mjs
│   └── test/
├── infra/
│   ├── main.tf                        # Shared services, storage and stage settings
│   ├── feedback-gamma.bicep            # Intake Function and queue infrastructure
│   ├── monitor-gamma.bicep             # Log Analytics and data collection
│   ├── variables.tf
│   ├── identity/                      # Independent Entra application registration and state
│   ├── outputs.tf
│   └── stages/                        # <stage>.tfvars and <stage>.backend.hcl for gamma and prod
├── docs/mr-onehook-pro.md             # Mr OneHook Pro: plans, subscription rules, attachments, State contract
├── CONTEXTUAL_AI_IMPLEMENTATION_PLAN.md
└── README.md
```


## Stages and custom domains

The [stage definitions](infra/stages) use separate state keys. Only gamma is enabled for routine deployment.

| Stage | URL | Azure app | State key |
|-------|-----|-----------|-----------|
| gamma | `https://chatbot.gamma.onehook.club` | `mr-gamma-api` (rg `onehook-chatbot-rg`) | `terraform.tfstate` |
| prod (configuration only) | `https://chatbot.onehook.club` | Separate App Service target, access disabled | `prod.terraform.tfstate` |

```sh
cd infra
terraform init -reconfigure -backend-config=stages/gamma.backend.hcl -backend-config=use_oidc=false
terraform plan -var-file=stages/gamma.tfvars
```

For local inspection, sign in with `az login` and export `ARM_SUBSCRIPTION_ID` for the gamma subscription before running these commands. Never commit state or saved plans. Routine deployment uses workload identity federation through Azure Pipelines.

The OneHookClient DNS stack owns the Route 53 records. Gamma binds its custom hostname and managed TLS certificate in the Container Apps environment. See [domain setup and recovery](serverless/README.md#rebuilding-the-gamma-infrastructure) before changing DNS or TLS.
