# Mr. OneHook feedback in gamma

[Shared developer queue](https://dev.azure.com/onehookclub/OneHook/_queries/query/0ec08d28-bd84-40c3-9f93-2ebee65dfee8/) · [OneHook Admin](https://admin.onehook.club/onehook/gamma/_feedback)

The intake Function evaluates the rating before deleting its encrypted evidence. Its output is a finding, a list of affected components and a symptom selected from controlled vocabularies. The independent engineering Function receives an opaque record reference on Azure Queue Storage. A private Azure Boards issue tracks each actionable case. Readers, Contributors and OneHook Team can see the area without access to the Admin portal.

```mermaid
flowchart TD
  Ticket[Published gamma ticket] --> Queue[review-events]
  Queue --> Verify[Read current version and ownership]
  Verify --> Board[Private Azure Boards issue]
  Board -->|External or mixed ownership| External[Open handoff with affected systems]
  Board -->|Unclear, unsafe or access sensitive| Human[Developer investigation]
  Board -->|Mr. OneHook| Repro[Prepare scoped patch and regression]
  Repro --> Proof[Azure runs the regression on both commits]
  Proof -->|Unconfirmed| Human
  Proof -->|Fails before and passes after| PR[Bot pull request]
  PR -->|Requested changes| Revision[Revise under the same restrictions]
  Revision --> Proof
  PR -->|Human approval and validation| Merge[Merge approved head]
  Merge --> Release[Run gamma deployment and live tests]
  Release --> Clients[Chrome, Android JVM and iOS Simulator]
  Clients --> Confirm[Verify revision and conditional ticket update]
  Confirm --> Mail[Resolve board and notify gamma mailbox]
```

## Ownership and evidence

- [Intake](../../backend/src/feedback/worker.ts) commits the sanitized report and deletes raw evidence atomically. Praise alone stays in the Admin inbox. A missed dispatch, stalled case or existing open report is discovered by the intake recovery pass. Older tickets without reliable ownership go to developer investigation.
- [Case routing](cases.mjs) accepts only current Mr OneHook reports from gamma. The worker re-reads authoritative state on every delivery. The record path, timestamp and fingerprint identify a rating version. Matching evidence can share an investigation while it is active. A new report after closure can start a new investigation.
- [Azure Boards](board.mjs) projects the case into the private Mr OneHook Feedback area. A stable marker repairs a lost create response. The title and Admin review field show the status, affected components and work item reference. No message, member identifier, feedback token or original note goes on the board or GitHub. An external handoff stays open for the owning developers. Editing the board cannot authorize a PR, deployment or resolution.
- [Proposal generation](proposal.mjs) consumes a typed diagnosis, a synthetic reproduction and relevant public source files. The model receives no secrets or tools. Only the listed behavior modules in this repository can change. Each proposal adds one independent regression. Tests already in the repository, other repositories, authentication, pipelines, infrastructure and deployment configuration are excluded from automated edits.
- [Proof](reproduce.sh) runs on a disposable hosted agent without a service connection, secure files or member credentials. The original and candidate sources must compile. The original must fail an assertion and the same test must pass on the candidate. Missing evidence leaves the report open. When the base assertion is confirmed and the patch fails, the worker can try two replacement branches. It reuses the original test verbatim and starts each proposal from the same base. A failed proof can leave a candidate branch for investigation.
- Signed GitHub webhooks and authenticated Azure DevOps build completions wake only indexed cases. The worker independently checks bot identity, repository, branch, base, head, reviewer and the Azure result. A formal change request may produce a non-forced commit and requires fresh review. Only the specific SDK billing refusal can be waived after successful equivalent Azure checks. If main changes, a clean refresh reuses the exact patch and test blobs on the new base. Overlapping files require developer intervention. Each new head needs its own proof, validation and approval. The agent also checks that main contains the feedback queue publisher before merging a fix so an old release cannot remove intake.
- The release must pass the live API, concurrency, unit, integration, stress and browser suites for the exact merged revision. The hosted clients exercise the no-save flow and a capability-specific conversation check. The generated regression covers the defect itself. The Android runner uses the real JVM client and action selection. The iOS runner exercises UIKit in a simulator. Physical-device and full-screen interaction tests remain separate.
- Resolution requires all three client tasks, the live revision, a conditional write and a matching readback. The private ticket records PR and build IDs. The mail operation uses a stable UUID. A retry checks the original send before recording completion. Investigate ambiguous sends before resending.

## Running and maintaining the workflow

1. Keep the gamma-only identities separate. The intake identity needs Storage Queue Data Message Sender on `ohreviewgammaag8rob/review-events`. The review identity uses its own storage, the gamma model and dedicated email sender. Limit its access to the `aisessions` container with the following Azure role condition. The condition excludes listing, deleting, transcript access and the receipt key.

```
((ActionMatches{'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read'} AND NOT SubOperationMatches{'Blob.List'}) OR ActionMatches{'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/write'}) AND @Resource[Microsoft.Storage/storageAccounts/blobServices/containers/blobs:path] StringLike 'feedback/*'
```

2. Install the feedback GitHub App only on `pushpsood/OneHookUXEnhancement`. Use a non-exportable signing key named `github` in the dedicated Azure Key Vault. Request metadata and checks read, contents and pull requests write. The private `review-config` secret provides the repository and bot IDs, trusted human reviewer IDs, installation ID, webhook secrets, sender, recipient and enable switch. Old per-ticket configuration fields are ignored.
3. In the private Azure project, grant the managed identity work item read and write on the dedicated area only. Grant build read, definition read and queue permissions on pipeline 1 for validation and pipelines 3 and 4 for client checks and proof. Allow editing queue configuration on 3 and 4 to set pinned revisions. Scope the synthetic variable group and secure files to pipeline 3. Keep the dedicated `codex/mr-feedback-tests` runner ref and the reviewed SHA pins in [services.mjs](services.mjs) available. Update pins only after reviewing the corresponding fixture and YAML changes.
4. Deploy the intake ZIP from a passing trusted build and the [review package](package.sh) to their respective gamma Functions. Verify `GET /api/review/status?probe=board` with a Function key. It validates without creating an issue. The authenticated status route supports pagination and an optional case key. A POST with a case key requests reconciliation after a failure. It cannot create a ticket or supply instructions. Inspect both poison queues and resolve permission or configuration issues before replay.
5. Run `npm ci --ignore-scripts && npm test` here. The client pipeline’s `warmup` mode only compiles the simulator, `exercise` submits duplicate synthetic votes then deletes sessions, and `simulator` isolates iOS. Only `all` with the expected journey and revision counts toward release. The cache contains compiled simulator products only. Login occurs after simulator startup. The synthetic member has matching disabled.

There is no scheduled device check or automatic production release.

## Mobile test pool

Azure Pipelines owns the queue and the pass/fail decision. Only the trusted gamma client definition (3) has access to the OneHook-Gamma-Mobile pool. The pool and secure inputs have branch checks for `refs/heads/codex/mr-feedback-tests`. Neither PR code nor arbitrary client branches should run on the Mac. Keep those jobs, including proof of generated changes, in disposable Microsoft-hosted environments.

The hosted [routing step](mobile-route.mjs) reads the pool using the project build identity with Reader access on this pool. The default `mobile: auto` selects the expected agent ID, name, OS, architecture and capability only if it is enabled, idle and online. If that read fails or the agent is unavailable, the existing macOS and Ubuntu jobs run in Azure. Choose `mobile: hosted` for maintenance. The Mac can also decline before testing when storage is low. For release checks, the review Function checks for an unclaimed job after routing and for a lost agent. It may queue one hosted run for the same revision and journey. A cancellation or failed test is never a reason to accept a fallback. All required live steps must pass on one successful run. Only `suite: all` counts as release evidence.

- The Mac runs the official ARM64 Azure Pipelines agent via `club.onehook.gamma-mobile`, a launchd job running under the non-admin `ohgamma` account. It has its own home, simulator, Android SDK, JDK 21 and credentials. It has no interactive password or cloud deployment connection. No personal access token is required at runtime. Do not copy the agent credential files or run this service under a developer's login.
- Use `suite: probe` to check toolchains and simulator startup without logging into gamma. Use `warmup` to prepare the iOS test bundle, `simulator` or `android` to test a single client and `all` for the web and both mobile clients. Only `exercise` submits synthetic ratings. Keep the endpoint revision pinned, even when reusing a cached build.
- The [local cache](mac-cache.sh) is under the service user's Library/Caches/OneHook-Gamma. Cache keys track the pinned input digests, fixture generator and toolchains. Backend-only changes preserve the binaries. The iOS test uses test-without-building and a separate iOS 26 simulator called OneHook Gamma CI. Android uses Gradle's incremental compiler with the test task forced to rerun. This covers the targeted JVM client journey. Full mobile suites and Android emulator coverage remain separate.
- To pause the agent, disable it under Organization settings → Agent pools → OneHook-Gamma-Mobile → Agents. Let any current job finish. A new probe should select the hosted pool. When replacing a machine, register a new agent and update the trusted ID checks and client pin through review before enabling it. Treat the cache as disposable. Leave personal developer directories and simulators alone.
