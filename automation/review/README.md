# Mr. OneHook feedback in gamma

[Shared developer queue](https://dev.azure.com/onehookclub/OneHook/_queries/query/0ec08d28-bd84-40c3-9f93-2ebee65dfee8/) · [OneHook Admin](https://admin.onehook.club/onehook/gamma/_feedback)

A thumbs-up stays with the member rating and optional encrypted note. Only a thumbs-down enters review. The intake Function evaluates the negative rating and retains [encrypted evidence](../../docs/feedback-resolution.md) until synchronized closure. Its output is a finding, a list of affected components and a symptom selected from controlled vocabularies. The independent engineering Function receives an opaque record reference on Azure Queue Storage. A private Azure Boards issue tracks each actionable case. Readers, Contributors and OneHook Team can see the area without access to the Admin portal.

```mermaid
flowchart TD
  Ticket[Published gamma ticket] --> Queue[review-events]
  Queue --> Verify[Read current version and ownership]
  Verify --> Board[Private Azure Boards issue]
  Board -->|External or mixed ownership| External[Open handoff with affected systems]
  Board -->|Unsafe or ownership unclear| Human[Developer investigation]
  Board -->|Incomplete personal diagnosis| Sol[Sol compares handler and product tests]
  Sol --> Astra[Astra challenges the hypothesis]
  Astra --> Control[Independent Gamma control]
  Control -->|Pass| Probe[Run selected synthetic example]
  Probe -->|Failure observed| Watch[Repeat once on a newer Gamma release]
  Watch --> Paused
  Probe -->|No proof| Paused
  Board -->|Known owner and uncertain cause| Evidence[Replay only with synthetic inputs]
  Evidence -->|Defect observed| Manual[Notify developer for diagnosis]
  Evidence -->|Inconclusive| Paused
  Board -->|Mr. OneHook| Baseline[Replay synthetic turns on current gamma]
  Baseline -->|Defect observed| Repro[Prepare scoped patch and regression]
  Baseline -->|Inconclusive| Classify[Luna classifies the failure]
  Repro --> Proof[Azure runs the regression on both commits]
  Proof -->|Unconfirmed| Classify
  Classify -->|Transient infrastructure error| Retry[Bounded retry of affected job]
  Retry --> Verify
  Classify -->|Unproven reproduction| Plan[Sol revisits synthetic inputs]
  Plan --> Baseline
  Classify -->|Candidate failed| Fix[Sol then Astra within budget]
  Fix --> Repro
  Classify -->|No safe next step| Paused[Email and pause for developer guidance]
  Paused -->|Authorized guidance and budget left| Verify
  Paused -->|Lifetime limit| Human
  Proof -->|Fails before and passes after| PR[Bot pull request]
  PR -->|Requested changes| Revision[Revise under the same restrictions]
  Revision --> Proof
  PR -->|Human approval and validation| Merge[An authorized developer merges the approved head on GitHub]
  Merge --> Release[Run gamma deployment and live tests]
  Release --> Replay[Repeat frozen API conversation on merged gamma revision]
  Replay --> Confirm[Verify revision and conditional ticket update]
  Confirm --> Mail[Resolve board and notify gamma mailbox]
```

## Incomplete feedback

The intake worker processes the encrypted, redacted [execution snapshot](../../docs/feedback-resolution.md) including eligible earlier exchanges. Diagnosis can project up to six causally relevant steps into synthetic replay. Longer input stays available to the private reviewer. It excludes connection and private-context transcripts. The first pass uses Luna for classification and Sol for ordinary diagnosis. Ambiguous observations, unsupported details and newly identified architectural issues get at most one Astra pass before the conditional write publishes a sanitized projection. A direct deep diagnosis uses Astra once. Delayed deliveries use the same bound revision and attempt budget as fresh ones.

[Diagnostic research](research.mjs) receives typed categories, synthetic values and selected source packaged with the worker. The model can select only [reviewed product tests](experiments.mjs) and enumerated results. Each cycle can spend one Sol request and one Astra request on competing explanations. After a proven failure one additional metered Astra assessment can identify the likely module, cause and check. A missing opinion never invalidates the measured result. A model cannot supply arbitrary commands, prompts, URLs or assertions to this runner. The tests check relevance, factual accuracy, empathy and continuity through observable behaviors. A control must pass before the probe. A failed pipeline alone never proves a defect.

A successful main Gamma release wakes a reproduced experiment for one verification on a different live revision with an unchanged script. Production, validation and PR builds cannot schedule it. An authenticated operator can also POST the existing case key to the review status endpoint to revisit an older parked diagnosis or recover a missed release event. A matching open rating, no pending guidance and the case lease are required. The separate diagnostic record cannot grant GitHub access or resolve a ticket. Admin guidance can select another bounded investigation cycle. A ticket with a complete, actionable diagnosis follows the regular reproduction, regression, PR review and release path.

## Limits and developer intervention

[The investigation ledger](investigation.mjs) is stored with the leased case. Each cycle permits two standard patch drafts, two deep drafts and three infrastructure retries. Complex cases can skip the standard drafts. The worker can try one alternative synthetic setup if no defect was confirmed. Once the failing assertion is proven it is frozen. Neither a generated correction nor guidance may remove an assertion. A retry cannot reuse an earlier code change.

A rating revision has at most three cycles, 18 engineering model requests, 240,000 engineering tokens and 18 requested pipeline runs. Each request is reserved before dispatch. Token reservations use the request size in bytes, a framing allowance and the completion limit. Reported usage replaces the reservation after a successful response. Ambiguous requests keep their reservation. The caps apply to the engineering worker. Initial feedback intake, ordinary chat, automatic deployments and Azure infrastructure have separate consumption. The ledger is a usage guard, not an Azure invoice.

When intake identifies Mr. OneHook as the sole owner but cannot identify a cause, the worker can run a synthetic replay for eligible personal conversations. This path never opens a GitHub session, creates a patch or resolves a ticket. Confirmed failures need developer diagnosis. Inconclusive attempts can take guided input within the same limits. An operator can reconcile a previously parked investigation using the authenticated status endpoint for that exact case. The worker checks the current rating and ownership again before a replay.

A stopped investigation stays open. The worker updates the existing Azure Boards issue and emails the configured gamma engineering mailbox with the observed symptom, expected behavior, bounded history and links. A stable mail operation identifier is reused for status checks. In the [Admin desk](https://admin.onehook.club/onehook/gamma/_feedback), select an investigation focus and expected behavior and confirm resume. The existing ticket version, confirmed checks, PR approval gates and lifetime limits remain binding. The queue carries only opaque references. A corrected rating or deletion invalidates the old case.

## Ownership and evidence

- [Intake](../../backend/src/feedback/worker.ts) commits the sanitized report while retaining the protected exchange. Praise alone stays in the Admin inbox. A missed dispatch, stalled case or existing open report is discovered by the intake recovery pass. Older tickets without reliable ownership go to developer investigation.
- [Case routing](cases.mjs) accepts only current Mr OneHook reports from gamma. The worker re-reads authoritative state on every delivery. The record path, timestamp and fingerprint identify a rating version. Matching evidence can share an investigation while it is active. A new report after closure can start a new investigation.
- [Azure Boards](board.mjs) projects the case into the private Mr OneHook Feedback area. A stable marker repairs a lost create response. The title and Admin review field show the status, affected components and work item reference. No message, member identifier, feedback token or original note goes on the board or GitHub. An external handoff stays open for the owning developers. Editing the board cannot authorize a PR, deployment or resolution.
- [Proposal generation](proposal.mjs) consumes a typed diagnosis, a synthetic reproduction and relevant public source files. The model receives no secrets or tools. Only the listed behavior modules in this repository can change. Each proposal adds one independent regression. Tests already in the repository, other repositories, authentication, pipelines, infrastructure and deployment configuration are excluded from automated edits.
- [Proof](reproduce.sh) runs on a disposable hosted agent without a service connection, secure files or member credentials. The original and candidate sources must compile. The original must fail an assertion and the same test must pass on the candidate. Missing evidence leaves the report open. When the base assertion is confirmed and the patch fails, the worker creates a fresh branch for each permitted alternative. It reuses the original test verbatim and starts each proposal from the same base. A failed proof can leave a candidate branch for investigation.
- GitHub requires a PR into `main`. [The update rule](https://github.com/pushpsood/OneHookUXEnhancement/rules/29887891) allows the owner, repository writers and the OneHook Feedback Agent app to merge through PRs. Grant the app only the pull request exception on the update rule. The app has no approval exemption. [The approval rule](https://github.com/pushpsood/OneHookUXEnhancement/rules/29942505) requires one independent approval for everyone except `pushpsood`, who can use the owner override. GitHub prevents self-approval. Once another writer approves, the author can merge if they have write access. Code changes dismiss stale approvals.
- The feedback worker can merge its own active Mr OneHook ticket fixes after one current writer approves the exact commit. Other PRs, including changes to this worker, keep their existing review and merge process. It verifies GitHub user IDs and current write access separately from the allowlist for private reviewer commands. A merge override is insufficient evidence to automatically close a feedback ticket.
- Signed GitHub webhooks and authenticated Azure DevOps build completions wake only indexed cases. The worker independently checks bot identity, repository, branch, base, head, reviewer and the Azure result. A formal change request may produce a non-forced commit and requires fresh review. Only the specific SDK billing refusal can be waived after successful equivalent Azure checks. If main changes, a clean refresh reuses the exact patch and test blobs on the new base. Overlapping files require developer intervention. Each new head needs its own proof, validation and approval. The agent also checks that main contains the feedback queue publisher before indicating the PR is ready to merge.
- [Replay planning](replay-plan.mjs) receives approved categories, ordered turn outcomes and synthetic replacements for constraints. Unsupported or private cases remain open. The API step runs a fixed interpreter with no code generation, attachments, device, browser or release credentials. The test login belongs to an isolated gamma member with matching disabled.
- [Pipeline 3](replay.yml) starts a fresh authenticated session. Setup must succeed and a final behavioral expectation must fail before a fix is attempted. A transport error, mixed revision, missing session or failed cleanup invalidates the experiment. Every request checks the pinned release. The runner verifies stored turn count, deletes its session and checks that it is gone. Only counts and a digest are logged.
- [The resolution gate](replay-gate.mjs) requires the approved merged release, all mandatory backend suites and the same frozen script on the live merge revision. The run belongs to this rating version. Even an exact duplicate needs a fresh post-fix replay. The worker checks the runner commit, parameters, successful task and digest in Azure, then conditionally writes the ticket and reads it back. The notification uses a stable operation ID.
- A changed vote, inconclusive baseline, failed replay, unrelated successful build or stale release keeps the ticket open. Investigate the case through Azure Boards and the linked API builds. Never put raw feedback into build parameters.

## Running and maintaining the workflow

1. Keep the gamma-only identities separate. The intake identity needs Storage Queue Data Message Sender on `ohreviewgammaag8rob/review-events`. The review identity uses its own storage, the gamma model and dedicated email sender. Limit its access to the `aisessions` container with the following Azure role condition. The condition excludes listing, deleting, transcript access and the receipt key.

```
((ActionMatches{'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read'} AND NOT SubOperationMatches{'Blob.List'}) OR ActionMatches{'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/write'}) AND @Resource[Microsoft.Storage/storageAccounts/blobServices/containers/blobs:path] StringLike 'feedback/*'
```

2. Install the feedback GitHub App only on `pushpsood/OneHookUXEnhancement`. Use a non-exportable signing key named `github` in the dedicated Azure Key Vault. Request metadata and checks read, contents and pull requests write. The private `review-config` secret provides the repository and bot IDs, trusted human reviewer IDs, installation ID, webhook secrets, sender, recipient and enable switch. Old per-ticket configuration fields are ignored.
3. In the private Azure project, grant the managed identity work item read and write on the dedicated area only. Grant build read, definition read and queue permissions on pipeline 1 for validation and pipelines 3 and 4 for API replay and regression proof. Allow editing queue configuration on 3 and 4 to set pinned revisions. Scope the synthetic variable group to pipeline 3. Point it at [replay.yml](replay.yml) on the dedicated ref. It requires no secure files. Keep the dedicated `codex/mr-feedback-tests` runner ref and the reviewed SHA pins in [services.mjs](services.mjs) available. Update pins only after reviewing the corresponding fixture and YAML changes.
4. Deploy the intake ZIP from a passing trusted build and the [review package](package.sh) to their respective gamma Functions. Verify `GET /api/review/status?probe=board` with a Function key. It validates without creating an issue. The authenticated status route supports pagination and an optional case key. A POST with a case key requests reconciliation after a failure. It cannot create a ticket or supply instructions. Inspect both poison queues and resolve permission or configuration issues before replay.
5. Run `npm ci --ignore-scripts && npm test` here. The authenticated read-only status probe `?probe=replay&run=<id>` checks a completed replay through the managed identity. It neither schedules a job nor grants resolution.
6. The old client template and build caches are retained for separate mobile testing. The Mac is disabled in Azure pool 11 and no feedback job targets that pool. Pipeline 3 is a hosted Linux job. It accepts only data for a specific rating version, phase and revision.

## Review lifecycle in gamma

The GitHub webhook delivers pull requests, reviews, inline comments, conversation comments, check runs, pushes and branch deletions. The signature and repository are checked before enqueueing a case reference. The worker reads GitHub again under the case lease. A five-minute Azure timer pages through due cases to recover missed events. Closed or abandoned PRs are checked hourly and completed cases are checked every six hours for reversions. A push to main also wakes tracked cases. Missing events cannot grant approval.

Only allowlisted humans on the bound bot PR can issue commands. Use a new comment for each command. An edit cannot lift a hold or start a code change. A comment, model classification or build result never counts as a review.

| Comment | Effect |
| --- | --- |
| /explain | Explain the synthetic scenario, proof and checks |
| /pause | Hold the merge until a reviewer resumes it |
| /resume | Release a reviewer hold and require a fresh approval |
| /revise followed by a change | Request a scoped edit with the original assertion and new proof |
| /retest or /retry | Repeat the applicable check within the existing budget |
| /abandon followed by a reason | Close the PR, link the reason and leave the ticket open |
| /reopen | Reopen the paired PR if its branch is intact and request a fresh review |

Questions about behavior can use the public implementation diff for the bound head. Replies fall back to the synthetic scenario and build evidence if the model cannot ground its answer in an allowed file. Optional suggestions stay advisory. Ambiguous requests can pause the merge for clarification. Azure OpenAI can classify free text but cannot approve work or lift a hold. Bot replies carry a deduplication marker. Private chat text never belongs in public comments. Report out-of-scope client, data or service work in the developer queue.

The worker rechecks the approved head, target, ticket and Azure proof, then records the review and validation IDs before asking GitHub to merge that exact SHA. A lost response can be reconciled from the recorded request. If GitHub rejects the request the ticket stays open. No fallback account is used. Automated ticket resolution requires a matching human approval submitted before the merge, successful proof and validation and the reviewed change. Source changes outside the proposal, missing evidence, failed deployments and changed branches keep the ticket open. A reviewer can correct the issue and request another check. A missing review or stalled check generates a reminder after 24 hours. Terminal investigation limits still require developer intervention.

A successful ticket-specific replay against the actual deployed gamma revision is mandatory. Once OneHook Admin, Azure Boards and the resolution email are confirmed, cleanup checks the PR, evidence, branch ownership and open dependents again. It deletes only the merged branch using the exact old Git object ID. Changed refs, unmerged attempts and pinned harnesses are preserved. Reconciliation compares the affected source files against their pre-fix blobs. An exact restoration reopens the ticket for developer investigation with the original proof intact. Partial rewrites require human diagnosis.

### Operator verification

The authenticated status endpoint accepts a POST with probe=exercise to enqueue an isolated drill. Fetch the result with a GET using probe=exercise and the returned run. The drill calls the same state machine with simulated effects. It has no credentials or live case access. A GET with probe=audit and a completed case key independently checks real GitHub and Azure evidence without writing to them. The admin-only draft route accepts no caller-supplied source. It can publish only the deployed, successful pipeline 4 package on an automation-only feedback branch for human review.

### Reviewing changes to the worker

A worker release PR has no member ticket. On an open bot-authored PR for the deployed automation package, an authorized reviewer can ask how a change was tested in a conversation or inline comment. The worker checks the current head, branch, repository, changed paths and successful pipeline 4 run. It cites passing tests from the public file and the verified test summary. If an older comment refers to a file that has changed, ask on the current revision. The original GitHub delivery can be redelivered after deployment if it arrived before the handler was available.

These questions use a separate receipt for each comment. They cannot create a ticket, grant approval, change code, merge, deploy or trigger branch cleanup. The worker release still requires human review and a separate merge. A ticket-specific gamma replay belongs to a feedback fix.


### Proving a conversation before review

The first authenticated gamma replay establishes the failure. Pipeline 4 then uses its pinned runner to run the exact same synthetic turns and assertions through the compiled candidate member API. The host checks the reply and structured result for every turn, the session history, and deletion. Only synthetic messages cross the isolated container boundary. The test server uses an ephemeral signing key, an in-memory blob store and the gamma route configuration. It has no access to a real member, secrets or external networks. Unavailable dependencies block publication. Never substitute generated replies or a successful helper test for this check.

A successful proof belongs to one Azure run, repository, ticket, baseline, candidate, script and runner commit. The worker requires both the original regression test and a separate successful conversation task with the expected digest. A missing task, wrong digest, prior run or stale branch cannot open a pull request. Revisions and base refreshes use an unreferenced commit until the same checks pass. The worker checks ownership and current review state again before advancing the branch. A changed head still requires new human review. Keep the runner ref in candidate-proof.mjs available when cleaning up work branches.

After merge, the authenticated gamma replay runs again on the deployed revision. Only that replay and a successful release can resolve a ticket.

A failure in the live release suite leaves the original ticket open. A short-lived deployment instruction may bind a single correction to that failed build, approved merge, unchanged ticket and exact owned retry branch. The worker verifies the live revision, branch, regression path and changed modules before it reserves another proof. The prior approval and validation cannot authorize that correction. The follow-up runner keeps the first regression intact and checks a separate test against the failed release. The same conversation must pass again before another PR can open. Once resolution is verified, cleanup rechecks both approvals, merge trees and branch heads. Branches still in use or changed since review are preserved.

## Gamma feedback provenance

Register dedicated Gamma CI and QA identities on both Functions with the operator-managed
`GAMMA_FEEDBACK_FIXTURES` JSON map. Each key is the unpadded base64url SHA-256 of the
verified Gamma Cognito subject. Values are `ci` or `qa`. Keep this map out of Git, logs
and release artifacts. Re-register before using a replacement identity or a disposable
test account. The live release verifies both CI identities against the intake registry
before submitting feedback. Missing or invalid registration leaves ordinary review enabled.

The intake worker respects the explanation deadline and receipt binding. It atomically
replaces registered test evidence with a synthetic rating, preserving thumb restoration.
QA ratings consume no model budget and generate no developer requests. A successful
CI rating with a negative vote and an explanation triggers a single classifier health
check on a fixed example. The release requires linked delivery, a successful Luna
call and no ordinary review, diagnosis or engineering dispatch on the test traces.
Use the isolated
exercise for the investigation workflow. Reports without an observable failure or a
supported replay remain open with a specific evidence request. A failed live replay
and a confirmed defect continue to use the escalation policy.

An authenticated GET of `review/status?probe=triage` pages through bounded operational
fields. An optional temporary `GAMMA_FEEDBACK_CENSUS` contains comma-separated SHA-256
hex digests of active non-test partition keys for positive account verification. It
grants no authority. Remove it after the audit. Neither endpoint returns account keys.
For an audited terminal fixture, an operator can POST `review/fixture?key=…` using admin
authentication. The Function checks the registry and ticket version under a case lease.
It refuses active work and requires an exact passing verification build on the current
Gamma revision for a confirmed baseline. Supply that build number in `run`. This
separates the rating from the Admin queue and retains the original diagnosis and ledger.
Keep the corresponding Boards item in the private Gamma QA area for historical review.

Before acting on an open rating, the service checks the digest of the retained encrypted exchange, including all referenced legacy objects. See [evidence incidents](../../docs/feedback-resolution.md) for blocked closures, delivery retries and the critical alert.
