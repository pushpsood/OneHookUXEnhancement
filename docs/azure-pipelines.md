# Delivering Mr OneHook from GitHub

[Mr OneHook in Azure Pipelines](https://dev.azure.com/onehookclub/OneHook/_build?definitionId=1) uses the GitHub App connection to [OneHookUXEnhancement](https://github.com/pushpsood/OneHookUXEnhancement). The private Azure DevOps project is **OneHook**. Keep GitHub as the sole source of commits. No mirror or repository access token is required.

| AWS concept | OneHook on Azure |
| --- | --- |
| CodePipeline source action with CodeConnections | Azure Pipelines GitHub App subscribed to this repository |
| CodeBuild buildspec | [azure-pipelines.yml](../azure-pipelines.yml) and [build.sh](../pipelines/build.sh) on a Microsoft-hosted Linux agent |
| Pipeline artifact | One `release` artifact containing ZIPs, the tested Linux image and SHA-256 digests |
| Stage IAM role | An Azure Resource Manager service connection with its own Entra workload identity |
| Deployment stage | [stage.yml](../pipelines/stage.yml) runs Terraform and deploys gamma to [Container Apps and Functions](../serverless/README.md) |
| Manual approval action | An Azure DevOps approval check on the production service connection |
| Terraform state in S3 | An Azure Blob per stage with lease-based locking |

## Operating a run

A push to `main` that changes the backend, SDK, infrastructure or pipeline starts CI. GitHub PR triggers are disabled for this deployment pipeline. Both Azure connections have a branch check for `refs/heads/main`. The build uses no Azure deployment credentials.

1. The build generates and tests the Smithy client, checks the generated contract copies, runs backend tests and an HTTP test against Azurite. It builds a Linux x86-64 distribution on Node 24 with the ffmpeg executable and production dependencies. It checks Terraform's binary digest, formatting, provider lock and configuration.
2. Gamma downloads the package, verifies its digest and initializes only the gamma state. The release script checks the planned stage and app and refuses deletions, replacements and forgotten resources. It applies the saved plan, deploys the feedback ZIP and publishes the tested image to the gamma registry. It verifies the four independent job digests and the revision at `/health`. Plans and state files stay off published artifacts.
3. Automated runs stop at gamma. For a manually queued `production` release, the **prod** stage waits for the designated approver after gamma succeeds. Open the run, select **Review**, compare the commit, package digest, gamma behavior and infrastructure changes, then approve or reject. A newer run can reach gamma while an older one waits. Reject obsolete promotions. Each environment has an exclusive lock. GitHub CI batching is off.
4. Manual **Run pipeline** offers `validate` for tests only, `gamma` to stop after the test deployment, and `production` for the complete gated sequence. The web app ZIP is shared. The feedback Function ZIP deploys only to gamma. Per-stage Terraform plans use different state files and variables.

**Production access is intentionally off.** Its Azure DevOps connection and approval check exist. The pipeline has no authorization to use that connection. The production identity has no federated credential or Azure roles. Keep it disabled until the owner authorizes access. Approval alone cannot activate the identity. Production member features also have separate [activation requirements](../README.md#activation-status).

## Test coverage

[The test runner](../pipelines/test.sh) executes the backend suites on the Linux build agent and again after deployment. On the second pass it verifies the ZIP digest, replaces the locally compiled application with the exact shipped JavaScript and static files, and restores the test code separately. Both phases publish JUnit reports to the **Tests** tab. The backend suite runner collects results even if an earlier backend suite fails. The [report validator](../pipelines/test_reports.py) wraps every case in a named JUnit suite, including standalone Node tests. It rejects missing, empty, malformed, failed or skipped reports. The Azure totals count individual cases, excluding parent groups. A failed release check or missing test publication fails the job. A failure after a rollout requires remediation. It does not roll back automatically.

| Check | Before deployment | After deployment |
| --- | --- | --- |
| SDK and contracts | Generate and test the client, compare manifests and OpenAPI | Recheck backend requests and responses against the build's OpenAPI |
| Unit and behavior | Policy, fallback, consent, safety, privacy, memory and replay | Repeat on the packaged application |
| Integration | HTTP with signed test identities, Azurite Tables and Blobs, controlled service responses | Repeat in a fresh emulator against the package |
| Stress | 480 loopback HTTP requests from 40 concurrent visitors, 2,000 parallel member reads and competing storage claims | Repeat on the release agent without directing stress traffic at shared services |
| Browser | Locally served mobile and desktop product guide in Chrome | Visit the live gamma guide, check the revision, stream a reply, send a second question and reset |
| Live service | None | Check the running SHA, 12 health reads in batches of three, public FAQ and authentication boundaries. Gamma also exercises Azure AI and the private test pair |

For isolated feedback changes, validation and gamma skip the standalone Chrome guide. [Suite selection](../pipelines/test_reports.py) checks all changed paths against the first parent. Unknown or mixed changes retain the guide suite. The [feedback workflow](../automation/review/README.md) requires ticket-specific API replay on Azure Linux before automatic resolution.

The gamma-only [trace check](../pipelines/verify-traces.mjs) requires ingestion of this release's public, member and feedback worker traces in Azure Monitor. See the [monitoring runbook](gamma-monitoring.md) for setup and failure investigation.

The [live tests](../pipelines/live.test.mjs) require `X-OneHook-Revision` to equal the GitHub source SHA baked into the package. They wait for public ingress to serve the new revision. The trace gate also requires successful poll spans from the three scheduled jobs on this revision. The stress guard fails above a two-second local HTTP p95. The [Chrome suite](../backend/scripts/guide.test.mjs) fails if the quick reply takes five seconds or longer. These are regression limits. They do not describe typical production latency.

### Gamma test accounts

The private Azure Pipelines variable group `mr-onehook-gamma-members` has a main-branch check and grants access to the Mr OneHook pipeline only. It is referenced in the gamma stage only. Its variables include `GAMMA_LOGIN_CLIENT`, the masked `GAMMA_PAIR_ID` and the masked username and password pairs `GAMMA_MEMBER_0_USERNAME`, `GAMMA_MEMBER_0_PASSWORD`, `GAMMA_MEMBER_1_USERNAME` and `GAMMA_MEMBER_1_PASSWORD`. Only the live test step receives the secrets in its environment. Missing credentials or a failed login fail the suite.

The two synthetic Cognito members represent Infinity with Pro and Must with Free. They use no personal phone or email delivery, have no public matching profile and share a dedicated synthetic State match. The match is a seeded fixture for trusted connection reads. The tests do not perform onboarding, verify someone's likeness, send invitations, enable public discovery or write to real candidate feeds. The pipeline exercises a confirmed write against a controlled Matching response. Its live tests verify that matching is off and a preview using saved interests cannot update Discover. The account review first requests profile details. If that view is missing, the assistant can report only the mode verified by OneHook State.

For a live write and a mutual match, use the [disposable gamma matchmaking test](agent.md#disposable-gamma-matchmaking-check) separately. It requires two fresh accounts with prepared matching profiles. It checks cancellation after interest reuse, writes a confirmed preference, reads the attributed candidate back, then checks both likes, shared context and revocation. The permanent CI pair must never be reused for this operation.

Sign-in happens on each run using the gamma application client. The pipeline stores no AWS administrator credential. Tests use synthetic content and remove the test memory and session. Do not reuse these accounts for manual conversations. To rotate a test credential, change that synthetic user's password in gamma Cognito and the corresponding secret in the private variable group together. To retire the suite, remove its test dependencies, revoke the group authorization, and remove the dedicated fixture and accounts using the gamma administration workflow.

## Trust and state

| Stage | Connection and environment | Resource group | Blob in `onehooktfstate4x/tfstate` |
| --- | --- | --- | --- |
| gamma | `mr-onehook-gamma` | `onehook-chatbot-rg` | `terraform.tfstate` |
| prod | `mr-onehook-prod` | `onehook-chatbot-prod-rg` | `prod.terraform.tfstate` |

- In [Service connections](https://dev.azure.com/onehookclub/OneHook/_settings/adminservices), grant an enabled connection to this pipeline only. Keep branch checks and the production owner approval on the service connection, outside repository-controlled YAML. Recreate checks **before** authorizing a replacement connection. Maintain the exclusive locks in [Environments](https://dev.azure.com/onehookclub/OneHook/_environments).
- For each enabled stage, bind the exact issuer and subject generated by Azure DevOps to a dedicated Entra application via [workload identity federation](https://learn.microsoft.com/en-us/azure/devops/pipelines/release/automate-service-connections). The release job receives short-lived tokens via `AzureCLI@2`. Do not reuse the legacy GitHub principal or grant subscription-wide Contributor.
- Gamma uses Contributor on its chatbot resource group. Changes to Azure role assignments require a separately authorized administrator. The previously provisioned storage assignment is pinned in the stage configuration to avoid replacing it during migration. Retiring any shared identity requires an independent review of other consumers.
- The state role permits container metadata, blob listing and blob reads and writes for backend leases and updates. A role assignment condition restricts object access to the exact stage path. Never grant access to both state files to the same identity. No state access key is passed to the build.

## Directory resources

[infra/identity](../infra/identity/main.tf) owns the existing Entra application registration and its identifier URI. AWS uses this URI as the audience of the relevant managed identity token. The directory root has a separate `identity.gamma.tfstate` blob and deletion protection on both objects. The gamma deployment identity has no permissions on this state. CI validates the configuration offline. Directory changes require an authorized directory operator.

The application root receives the public `identifier_uri` through `aws_web_identity_audience`. This avoids granting the pipeline Microsoft Graph access. To inspect gamma from an authorized shell, run the following commands.

```sh
export ARM_SUBSCRIPTION_ID="$(az account show --query id -o tsv)"
terraform -chdir=infra/identity init -reconfigure -backend-config=gamma.backend.hcl -lockfile=readonly
terraform -chdir=infra/identity plan -var-file=gamma.tfvars
terraform -chdir=infra/identity output -raw identifier_uri
```

For gamma the import blocks refer to the original registration and URI. The migration imported both into the directory state, compared both resource IDs and the audience, and removed just the duplicate bindings from the application state under lock. Avoid applying pre-migration app revisions against the new state. A code rollback must preserve this state separation.

## Verification and recovery

Run these checks locally from the repository root with Java 21, Maven, Yarn Classic, Node 24, Chrome and Terraform.

```sh
(cd sdk && npm run build && npm test && npm run manifest:check-sync)
(cd backend && npm ci)
TEST_RESULTS="$(mktemp -d)" bash pipelines/test.sh
terraform -chdir=infra fmt -recursive -check
terraform -chdir=infra init -backend=false -lockfile=readonly
terraform -chdir=infra validate
```

For a provider update, review the version and regenerate checksums with `terraform -chdir=infra providers lock -platform=linux_amd64 -platform=darwin_arm64`. Keep the build lockfile read-only.

If a stage fails, inspect the first failed task in the Azure timeline. Check the connection, exact state path and Terraform plan before retrying. A healthy process proves HTTP readiness only. Check a synthetic public question, then authenticated test accounts for member scenarios. Revert a bad change on GitHub and use a new run for recovery. Never approve an old pending promotion to roll forward a newer change.

### Gamma feedback infrastructure

An authorized operator applies [feedback-gamma.bicep](../infra/feedback-gamma.bicep) in incremental mode to `onehook-chatbot-rg` before the first deployment. This creates the keyless host account, package container, work and poison queues, managed identity and scoped data permissions. Grant the isolated API send rights to the work queue through the [gamma operator bootstrap](../serverless/README.md#rebuilding-the-gamma-infrastructure). The reviewer can read the receipt key and read and update feedback, with no grant on chat transcripts. Keep the operator role separate from the release identity.

[Terraform](../infra/feedback.tf) creates a Linux Flex Consumption plan and Function only in gamma. The build packages the same tested modules with an independent dependency lock. Release checks both archive digests, publishes the worker first, checks queue and timer registration and deploys the API. The test job compares deployed worker modules to tested copies. Gamma requires an authenticated synthetic vote to reach a ticket after session deletion. See [feedback recovery](feedback-and-guardrails.md#gamma-review-worker).
