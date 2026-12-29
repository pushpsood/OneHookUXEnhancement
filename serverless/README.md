# Mr OneHook gamma compute

Gamma serves [Mr OneHook](https://chatbot.gamma.onehook.club/health) from Azure Container Apps Consumption in South India. [Pipeline 1](../azure-pipelines.yml) builds one Linux image for the API and four jobs. [Release](release.sh) checks the revision and image digest. Two Azure Function apps handle feedback using separate identities and packages. Production access is disabled for this workflow.

[Workloads](#gamma-workload-boundaries) · [Recommendation capacity](#recommendation-capacity) · [Feedback](#feedback-infrastructure) · [Check release](#identify-the-running-release) · [Check a worker release](#verify-a-feedback-worker-release) · [Rollback](#rollback-and-retirement) · [Investigate a failure](../docs/gamma-monitoring.md)

| Workload | Trigger | Scaling |
| --- | --- | --- |
| `mr-gamma-api` | Public HTTPS, target 12 concurrent requests | 1–4 replicas, each 0.5 vCPU and 1 GiB. No queue pollers. |
| `mr-gamma-media` | Azure Storage queue, polled every 10 seconds | 0–3 concurrent executions, each 1 vCPU and 2 GiB. One encrypted reference per job. |
| `mr-gamma-erasure` | Every 2 minutes | One scheduled replica by default, adjustable to four. Each grows from one to two concurrent SQS readers on backlog. |
| `mr-gamma-handover` | Every minute | One scheduled replica by default, adjustable to four. Each grows from one to four SQS readers on backlog. |
| `mr-gamma-renewals` | Every 5 minutes | One scheduled replica and conditional ledger claims to protect billing operations. Gamma uses fake payments. |
| `mr-onehook-feedback-gamma-ag8rob` | `mr-feedback` queue and one-minute integrity and retry timer | Intake Function in `onehook-chatbot-rg`. Reviews submitted evidence and publishes sanitized tickets. |
| `onehook-review-gamma-ag8rob` | `review-events` queue, signed GitHub events, Azure build events and five-minute sweep | Engineering Function in `oh-review-gamma-rg`. Tracks investigations, approvals, replays, notification and cleanup. |

Scheduled jobs reserve 0.25 vCPU and 0.5 GiB only while running. Erasure and handover perform at most eight receives per replica before exiting. Their replica counts are configured independently. Only in-process reader counts adapt to backlog. SQS retains visibility, retries and dead-letter handling. Monitor queue age when changing the intervals. The scheduled workers trade some pickup delay for short-lived, keyless access to AWS. Only media uses a queue-depth scaling rule in Container Apps.

## Gamma workload boundaries

[Container Apps](gamma.bicep) runs the API and four jobs from a shared image. The arrows below show data flow. The scheduled jobs initiate reads from SQS, and only the media job uses an Azure queue scaler.

```mermaid
flowchart TD
  accTitle: Gamma API, media processing and storage
  Clients[Web and mobile clients] -->|HTTPS| API[Container Apps API]
  API <-->|Federated access| Services[OneHook APIs on AWS]
  API -->|Inference| Model[Azure OpenAI]
  API <-->|Chat state and memory| Sessions[(Encrypted Cosmos DB)]
  API <-->|Files and ledgers| Storage[(Blob and Table Storage)]
  API --> Keys[Key Vault]
  Media -->|File key only| Keys
  API -->|Upload reference| MediaQ[mr-media-gamma]
  MediaQ -->|Scale on demand| Media[Media job]
  Media -->|Processing result| Storage
```

### Recommendation capacity

[MACRS 2.0](../README.md#macrs-20-in-personal-chat) runs in `mr-gamma-api`. It shares the existing encrypted member memory in Cosmos DB. Matching still owns candidates and their eligibility. No recommendation-specific database, queue or always-on worker is provisioned.

The API scales from one to four replicas. Replica count does not change the [Azure OpenAI allocations](../infra/chat-models.tf). Gamma configures 250,000 tokens per minute (TPM) and 250 requests per minute (RPM) **each** for Luna and Sol. Other workloads share those deployments. Terraform leaves dynamic throttling unset because these Global Standard deployments do not support that setting. Astra has 50 capacity units and does not participate in recommendation turns.

| Stage | Deployment | Completion token limit | When it runs |
| --- | --- | ---: | --- |
| Plan and reflect | GPT-6 Luna | 190 | Ambiguity, competing goals or negative feedback |
| Draft | GPT-6 Luna | 155 | One call can draft both a preference question and a conversational reply |
| Rank | GPT-6.2 Sol | 600 | Matching returned eligible profiles with a usable pass |
| Select | GPT-6 Luna | 60 | At least two validated proposals remain |

The [turn budget](../backend/src/agent/actPlanner.ts) caps a four-call turn at 1,005 completion tokens. This is a ceiling. Estimate spend from actual input and output tokens by deployment. Drafting and ranking can overlap. Planning gets up to 1.5 seconds. Competing proposals reserve up to 1.25 seconds for selection within the shared 6.5-second deadline.

[Azure Monitor](../infra/chat-model-alerts.tf) evaluates each deployment every minute. It warns at 200 requests or 200,000 observed tokens in a minute, and alerts on any HTTP 429 over five minutes. A burst can be throttled before the observed token counter reaches the threshold.

For latency investigations, compare `Recommendation inference` stage durations and token usage with `MACRS selection` call counts, alternatives and chosen responder. Check timeouts and rejected drafts separately. A clear search with eligible results normally uses just Sol. A pause uses no model. Measure end-to-end client latency separately from model duration.

### Scheduled workloads

The [workload role mapping](federation.py) limits each AWS caller to the service routes and queues it needs. The media job has no AWS role. Each scheduled job runs independently of API traffic.

```mermaid
flowchart TD
  accTitle: Scheduled jobs and their AWS dependencies
  SQS1[Erasure SQS queue] -->|Every two minutes| Erase[Erasure job]
  SQS2[Entitlement SQS queue] -->|Every minute| Handover[Handover job]
  Clock[Five-minute schedule] --> Renew[Renewals job]
  Erase -->|Delete member data| Azure[(Blob and Table Storage)]
  Erase -->|Delete partition without decryption| Cosmos[(Cosmos DB)]
  Handover -->|Membership and confirmation| State[OneHook State API]
  Renew -->|Check membership| State
  Handover --> Ledger[(Pro ledger)]
  Renew --> Ledger
```

The Pro ledger is in Table Storage. A successful account erasure includes that member’s ledger rows. See the [erasure and dead-letter policy](../README.md#account-deletion-userdeleted) for retry behavior.

### Feedback infrastructure

[Feedback intake](../backend/src/feedback/functions.ts) and [engineering](../automation/review/functions.mjs) use separate Function apps. The member request only needs to record a vote and arrange delivery. It can finish before analysis or a build starts.

```mermaid
flowchart TD
  accTitle: From the feedback API to engineering services
  Vote[Feedback API] -->|Thumbs down| Inbox[(Encrypted pending evidence)]
  Inbox -->|After note or deadline| Queue[mr-feedback]
  Queue --> Intake[Intake Function]
  Recover[One-minute intake scan] -->|Requeue due work| Queue
  Inbox --> Intake
  Intake -->|Retain evidence and publish| Desk[(Sanitized ticket in Blob Storage)]
  Desk --> Admin[OneHook Admin via API]
  Intake -->|Actionable ticket reference| Events[review-events]
  Hooks[GitHub and Azure build events] --> Events
  Sweep[Five-minute case sweep] --> Events
  Events --> Worker[Engineering Function]
  Worker <-->|Verify and update| Desk
  Worker <-->|Lease| Cases[(Private case records)]
  Worker --> GitHub[GitHub App and PRs]
  Worker --> DevOps[Azure Boards and Pipelines]
  Worker --> Mail[Communication Services email]
```

The engineering identity signs for the GitHub App through Key Vault. See [retries and duplicate deliveries](../automation/review/README.md#retries-and-duplicate-deliveries) for queue recovery and [review reconciliation](../automation/review/README.md#review-lifecycle-in-gamma) for merge and cleanup decisions.

## Identify the running release

The API, intake Function and engineering Function have independent deployment records. Compare each with its own release artifact. A later worker-only commit on `main` does not change the public API revision.

| Component | Release evidence |
| --- | --- |
| API and jobs | [Pipeline 1](../pipelines/stage.yml) ships the image. Compare `X-OneHook-Revision` with that release’s commit and check all four jobs use the expected digest. |
| Intake Function | [Pipeline 1](../pipelines/release.sh) deploys `feedback.zip`. Confirm `reviewFeedback` and `recoverFeedback` are registered. [Terraform](../infra/feedback.tf) owns the Flex Consumption app, and [Bicep](../infra/feedback-gamma.bicep) provides the prerequisites. |
| Engineering Function | [Pipeline 4](../automation/review/verify.yml) publishes `gamma-review/review.zip`. Its `BUILD` file records the source commit and Azure build number. Deployment to the gamma engineering host is a separate step. |
| Ticket replay | [Pipeline 3](../automation/review/replay.yml) runs an authenticated synthetic conversation. Its own source version identifies the runner. Its `revision` parameter identifies the API under test. |

The following checks read gamma only. Run them from an authenticated shell with the correct Azure subscription selected.

```sh
curl -fsS -D - -o /dev/null https://chatbot.gamma.onehook.club/health | grep -Ei '^(HTTP/|x-onehook-revision:|x-onehook-state:)'
az containerapp show -g onehook-chatbot-rg -n mr-gamma-api --query 'properties.[latestRevisionName,latestReadyRevisionName,provisioningState]' -o tsv
az functionapp list -g onehook-chatbot-rg --query "[?name=='mr-onehook-feedback-gamma-ag8rob'].[name,state]" -o tsv
az functionapp list -g oh-review-gamma-rg --query "[?name=='onehook-review-gamma-ag8rob'].[name,state]" -o tsv
```

Expect HTTP 200, the API release commit and `x-onehook-state: hybrid-v1`. The latest revision should match the ready revision and show `Succeeded`. Each Function query should return its app name and `Running`. If a row is missing, check the subscription and resource group. Host state alone cannot confirm that the expected package is active.

## Verify a feedback worker release

1. Confirm the expected repository, branch, commit and successful pipeline 4 build. Compare the ZIP’s `BUILD` record and packaged modules with that commit, including the shared `reviewScope.json`. Routine packages should contain no temporary `operator.json`.
2. Check the engineering Function deployment record and host state. Verify the six registered functions below. The draft endpoint requires a packaged build manifest.
3. Follow the [operator checks](../automation/review/README.md#operator-verification) for GitHub App identity, Boards access and the reconciliation timer. Run the isolated lifecycle scenarios and check every result. These tests simulate external effects.
4. For a ticket fix, check its own approval, release and signed-in replay. Use the completed-case audit to verify evidence without reissuing a vote, creating a PR or sending another email.

| Function | Role |
| --- | --- |
| `githubReview`, `azureBuild` | Validate incoming events and wake affected cases. |
| `processReview`, `reviewSweep` | Process queue deliveries under a case lease and recover missed events. |
| `inspectReview`, `publishReviewDraft` | Provide authenticated diagnostics and an admin-only worker draft operation. |

## Rebuilding the gamma infrastructure

Follow [the Gamma storage runbook](../docs/gamma-member-storage.md) for the serverless database, Key Vault, identity grants and migration checks. The API and media job require the original file key. The eraser does not need a decryption key.

1. Target only `onehook-chatbot-rg`. Shared gamma storage, models, State and the Matching stack are prerequisites. Register Microsoft.App and provision the registry, environment, identities and queues once with [bootstrap.bicep](bootstrap.bicep). The routine pipeline references the existing environment to preserve its certificate.
2. Bootstrap [feedback](../infra/feedback-gamma.bicep) and [monitoring](../infra/monitor-gamma.bicep). Run `python3 serverless/access.py` from the repository root to check the expected grants. The engineering Function has [its own resources](../automation/review/resources.bicep) and [identity setup](../automation/review/README.md#running-and-maintaining-the-workflow). Only an authorized operator should use `--apply` to provision missing grants. The release identity does not grant access. Use [federation.py](federation.py) with the gamma AWS profile to derive per-role trusts and grant the approved SQS and API routes from the Matching role. Media has no AWS role.
3. Build and check the image with [image.sh](image.sh) and [smoke.sh](smoke.sh). Use [gamma.bicep](gamma.bicep) with the digest and the secure `gamma_runtime_settings` output. Defaults are private ingress and manual jobs. Supply all parameters together when changing live settings. The four activation switches and `apiFloor` are set explicitly by the pipeline.
4. For a new domain, configure public ingress with a pending domain, publish the environment verification token as the gamma TXT proof, then request the TXT-validated managed certificate with `requestCertificate=true`. Bind the SNI certificate and verify TLS, health and revision before publishing the gamma CNAME. Preserve the TXT proof for renewal. The OneHookClient DNS stack owns the gamma records.
5. Keep one active consumer deployment for each scheduled responsibility. Enable media before routing uploads to the isolated API. Apply [gamma alerts](../infra/alerts-gamma.bicep) after the service and schedules emit telemetry.
6. A routine release from protected main checks the feedback triggers, API and job digests, live synthetic journeys and redacted traces. Use Azure Monitor to verify the job executions and watch the media poison queue and AWS dead-letter queues. An event job requires a test upload to exercise its processing path. No synthetic paid transaction runs in the release pipeline.

## Rollback and retirement

The former gamma B1 site is retired. The comparison below is historical. Use the [plan filter](../pipelines/safe-release.jq) to check proposed infrastructure changes. The normal release path blocks destructive replacements and recreation of the legacy gamma site.

- **API or job failure.** Follow the [encrypted storage rollback procedure](../docs/gamma-member-storage.md#offline-rollback) before switching storage adapters. Restore a compatible verified image digest with the complete gamma settings, identities, certificate, active schedules and replica floor. Recheck health, revision and job digests. Drain pending media before disabling its event rule.
- **Intake or engineering failure.** Identify which queue stopped progressing. Check that Function’s triggers, poison queue and deployment record. Restore its last compatible verified package. Preserve storage, leases, review history and queues. Reconcile a specific case only after confirming the cause.
- **Failed ticket release.** Keep the ticket open. A correction needs its own regression, candidate replay and fresh human approval. Use the [feedback workflow](../automation/review/README.md#proving-a-conversation-before-review) to verify recovery.

## Gamma measurements on 18 December 2026

[Benchmark](benchmark.mjs) requires an allowlisted gamma origin and an expected full commit SHA. Without a test file it makes only health requests. Member mode requires a private synthetic gamma login. Never commit a token. B1 and Container Apps ran the same application revision `d695115` for the paired benchmark.

| Measurement in milliseconds | B1 | Container Apps |
| --- | ---: | ---: |
| 1,760 health requests, 16 concurrent, p50 / p95 / p99 | 71 / 130 / 549 | 48 / 57 / 88 |
| Errors in that run | 0 | 0 |
| Unsaved weekly check-in, four samples, median / maximum | 163 / 310 | 89 / 99 |
| Session restore, eight samples, p95 | 123 | 89 |
| Single feedback receipt | 275 | 106 |

The API scaled from one to four replicas under load. The smaller 0.25 vCPU replica took 324 ms at the median for the four member turns. The release keeps a half-vCPU replica warm. Initial image provisioning took about 40 seconds. This is a deployment observation, not a typical cold-start measurement. A separate post-cutover test restored the same synthetic session at four-way concurrency. All 16 reads on each host returned matching content. Medians were 321 ms on B1 and 242 ms on the public Container Apps route. All three queued text attachments became ready in about 49 seconds. The new route trades extra background startup time for isolation. These samples do not estimate model generation throughput.

### Historical cost assumptions

South India USD list rates from the [Azure Retail Prices API](https://learn.microsoft.com/en-us/rest/api/cost-management/retail-prices/azure-retail-prices) on the measurement date. Use [Consumption billing](https://learn.microsoft.com/en-us/azure/container-apps/billing) for the idle criteria and subscription-wide allowances. The figures below are scenarios for a 730-hour month, before free usage and negotiated rates.

| Component | Estimate |
| --- | ---: |
| Linux B1 at $0.019/hour | $13.87 |
| One idle 0.5 vCPU / 1 GiB replica at $0.0000045/second | $11.83 |
| Basic registry at $0.1666/day | $5.07 |
| New idle baseline including registry, rounded after addition | $16.89 |
| One always active replica including registry, excluding jobs | $44.49 |

The three schedules start about 74,460 executions per month. At $0.0000075 per running replica-second, each additional average second per execution adds about $0.56/month. If every second of observed execution wall time were billed, these schedules would add about $20.17/month. This scenario uses mean durations of 38.2 s for erasure (5 runs), 34.2 s for handover (9), and 40.5 s for renewals (2). Scheduling and provisioning time can differ from billable replica time. Check Cost Management once usage posts. Active CPU costs $0.000024/vCPU-second and memory costs $0.000003/GiB-second. Requests cost $0.40/million above the included allowance. Add burst replicas, media, storage, telemetry, network and AI separately. The independent feedback Function predates this migration.
