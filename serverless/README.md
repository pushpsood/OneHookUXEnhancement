# Mr OneHook gamma compute

Azure Pipelines compiles the Container Apps definitions, builds an unprivileged Linux image from the same checksummed ZIP as App Service, and probes it offline. These checks require no subscription access. The current gamma deployment still serves traffic from App Service. No step in the release pipeline provisions Container Apps, publishes the image, changes DNS or grants an identity.

| Role | Trigger when active | Capacity and delivery |
| --- | --- | --- |
| api | Internal HTTP ingress | 0–4 replicas at 12 concurrent requests per replica by default. No background pollers. |
| media | Azure Storage queue | 0–3 jobs by default. One encrypted reference per job. Includes FFmpeg. |
| erasure | Every minute | Up to eight short SQS receives per replica. Independent parallelism from one to four. |
| handover | Every minute | Separate entitlement queue, same bounded receive policy and separate parallelism. |
| renewals | Every five minutes | One scheduled worker. Conditional claims remain in the Pro store. |
| feedback | Existing Azure Functions | Continues to own the review queue, recovery and engineering escalation. |

Erasure and handover have separate schedules and concurrency limits. They do not autoscale from AWS queue depth. Short scheduled batches preserve the existing Entra to STS exchange without storing AWS keys in Azure. Measure the one-minute scheduling delay against the handover objective before routing traffic. The existing contract still uses a shared AWS role. Restrict its replacement roles and trust to the required calls and identity subjects before enabling consumers.

## Gamma activation sequence

1. Verify the gamma subscription and resource group `onehook-chatbot-rg`. Check provider registration, regional quota, registry pricing and network access. Register Microsoft.App and provision or select a private ACR only when authorized. Use a digest of the exact pipeline-tested image from `serverless/image.sh`. Do not rebuild from another ref.
2. Create a user-assigned identity named `mr-gamma-<role>` per role in that group. Grant image pull and gamma trace ingestion to each. Restrict API data rights to the existing chatbot resources and queue send. Media needs read and write on the attachment and key storage, usage table, media queue, poison queue send and extraction services. Erasure needs session, quota and Pro cleanup. Renewals and handover need the Pro table and the gamma membership API. Use scoped federation for only the SQS and State routes required by each role. The current API identity must keep its access through rollback.
3. Preview `serverless/gamma.bicep` with the registry name and 64-character digest without the sha256 prefix. The only target is the gamma resource group. Leave `activateConsumers` false. The initial deployment creates private ingress and manual jobs. The API reads an allowlist of gamma settings. Never export the source app settings or deployment credentials.
4. Validate the internal hostname from inside the environment. Verify managed identity, warm and cold response times, authenticated feedback restore, file processing, synthetic erasure and entitlement redelivery. Keep the API private until the smoke suite passes. A manual job runs against actual gamma resources, so use isolated queues for destructive test fixtures.
5. Drain the original consumers before switching. Remove the original SQS settings and disable the embedded renewal timer together by setting the serving gamma process to `ONEHOOK_COMPUTE_ROLE=api` only after the media queue, access and job are verified. Enable the scheduled and event jobs. Check queue age, duplicate claims, poison messages and token exchange. Route the hostname only after ingress, certificates and rollback are tested.
6. Roll back by removing traffic from the new revision, draining media work and disabling job triggers. Restore the original gamma settings and remove the isolated role variable. Preserve storage and queues. Keep B1 until rollback is proven. There is no production target here.

The queue receives an encrypted reference before the file write. Failed publication fails the upload. If delivery beats storage, the job retries. A matching initial lease and ETag let one worker claim the file. Interruption leaves the message invisible for four minutes, longer than the three-minute lease. A fifth failure moves the encrypted message to the poison queue before acknowledging it. An expired or erased record cannot be recreated by redelivery.
