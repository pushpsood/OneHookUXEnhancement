# Mr OneHook gamma compute

Gamma serves `https://chatbot.gamma.onehook.club` from Azure Container Apps Consumption in South India. The [pipeline](../azure-pipelines.yml) publishes one tested Linux image. [Release](release.sh) verifies its checksum, revision, ACR digest, HTTPS response and job configurations. The feedback Function uses the same compiled modules. Production has a separate, approval-gated App Service path.

| Workload | Trigger | Scaling |
| --- | --- | --- |
| `mr-gamma-api` | Public HTTPS, target 12 concurrent requests | 1–4 replicas, each 0.5 vCPU and 1 GiB. No queue pollers. |
| `mr-gamma-media` | Azure Storage queue, polled every 10 seconds | 0–3 concurrent executions, each 1 vCPU and 2 GiB. One encrypted reference per job. |
| `mr-gamma-erasure` | Every 2 minutes | One scheduled replica by default, adjustable to four. Each grows from one to two concurrent SQS readers on backlog. |
| `mr-gamma-handover` | Every minute | One scheduled replica by default, adjustable to four. Each grows from one to four SQS readers on backlog. |
| `mr-gamma-renewals` | Every 5 minutes | One scheduled replica and conditional ledger claims to protect billing operations. Gamma uses fake payments. |
| `mr-onehook-feedback-gamma-ag8rob` | Feedback queue and recovery timer | Independent Azure Functions Flex Consumption deployment. |

Scheduled jobs reserve 0.25 vCPU and 0.5 GiB only while running. Erasure and handover perform at most eight receives per replica before exiting. Their replica counts are configured independently. Only in-process reader counts adapt to backlog. SQS retains visibility, retries and dead-letter handling. Monitor queue age when changing the intervals. The scheduled workers trade some pickup delay for short-lived, keyless access to AWS. Only media uses a queue-depth scaling rule in Container Apps.

## Rebuilding the gamma infrastructure

1. Target only `onehook-chatbot-rg`. Shared gamma storage, models, State and the Matching stack are prerequisites. Register Microsoft.App and provision the registry, environment, identities and queues once with [bootstrap.bicep](bootstrap.bicep). The routine pipeline references the existing environment to preserve its certificate.
2. Bootstrap [feedback](../infra/feedback-gamma.bicep) and [monitoring](../infra/monitor-gamma.bicep). Run `python3 serverless/access.py` to check all 29 scoped grants. Only an authorized operator should use `--apply` to provision missing grants. The release identity does not grant access. Use [federation.py](federation.py) with the gamma AWS profile to derive per-role trusts and grant the approved SQS and API routes from the Matching role. Media has no AWS role.
3. Build and check the image with [image.sh](image.sh) and [smoke.sh](smoke.sh). Use [gamma.bicep](gamma.bicep) with the digest and the secure `gamma_runtime_settings` output. Defaults are private ingress and manual jobs. Supply all parameters together when changing live settings. The four activation switches and `apiFloor` are set explicitly by the pipeline.
4. For a new domain, configure public ingress with a pending domain, publish the environment verification token as the gamma TXT proof, then request the TXT-validated managed certificate with `requestCertificate=true`. Bind the SNI certificate and verify TLS, health and revision before publishing the gamma CNAME. Preserve the TXT proof for renewal. The OneHookClient DNS stack owns the gamma records.
5. Disable legacy scheduled pollers before activating their replacements. A legacy fallback site uses `ONEHOOK_EXTERNAL_WORKERS=erasure,handover,renewals`. Confirm no embedded queue reads on that site. Enable media before routing uploads to the isolated API. Apply [gamma alerts](../infra/alerts-gamma.bicep) after the service and schedules emit telemetry.
6. A routine release from protected main checks the feedback triggers, API and job digests, live synthetic journeys and redacted traces. Use Azure Monitor to verify the job executions and watch the media poison queue and AWS dead-letter queues. An event job requires a test upload to exercise its processing path. No synthetic paid transaction runs in the release pipeline.

## Rollback and retirement

Keep the old site during the validation window. Before removing it, require a reviewed main release using the new path, the correct public HTTPS revision, passing live tests, a latency and cost comparison, active alerts and a single app on the B1 plan. The previous main pipeline targets the old site. Removing it before that pipeline is replaced can reprovision the plan.

Prefer restoring the last tested image digest using the same complete settings, identities, certificate, active jobs and replica floor. Keep each scheduled consumer single-owned. During the fallback window the old hostname is `onehook-chatbot-api.azurewebsites.net`. If switching traffic back, check the old certificate and keep its external worker list intact. Drain pending media before disabling the event rule. Never delete the queues, storage, feedback plan, managed environment or its certificate during B1 retirement. Retire only the old site's grants, old 5xx rule, App Service certificate and site, then its empty B1 plan. Refresh the gamma Terraform state on the next release. The [plan filter](../pipelines/safe-release.jq) rejects destructive changes and B1 recreation.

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

### Cost assumptions

South India USD list rates from the [Azure Retail Prices API](https://learn.microsoft.com/en-us/rest/api/cost-management/retail-prices/azure-retail-prices) on the measurement date. Use [Consumption billing](https://learn.microsoft.com/en-us/azure/container-apps/billing) for the idle criteria and subscription-wide allowances. The figures below are scenarios for a 730-hour month, before free usage and negotiated rates.

| Component | Estimate |
| --- | ---: |
| Linux B1 at $0.019/hour | $13.87 |
| One idle 0.5 vCPU / 1 GiB replica at $0.0000045/second | $11.83 |
| Basic registry at $0.1666/day | $5.07 |
| New idle baseline including registry, rounded after addition | $16.89 |
| One always active replica including registry, excluding jobs | $44.49 |

The three schedules start about 74,460 executions per month. At $0.0000075 per running replica-second, each additional average second per execution adds about $0.56/month. If every second of observed execution wall time were billed, these schedules would add about $20.17/month. This scenario uses mean durations of 38.2 s for erasure (5 runs), 34.2 s for handover (9), and 40.5 s for renewals (2). Scheduling and provisioning time can differ from billable replica time. Check Cost Management once usage posts. Active CPU costs $0.000024/vCPU-second and memory costs $0.000003/GiB-second. Requests cost $0.40/million above the included allowance. Add burst replicas, media, storage, telemetry, network and AI separately. The independent feedback Function predates this migration.
