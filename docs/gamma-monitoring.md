# Investigating Mr OneHook failures in gamma

Azure Monitor evaluates the rules and retains incidents. The gamma action group sends email on firing and resolution. A notification identifies the rule and links to the investigation. It contains no conversation samples. An enabled receiver and an action in the alert history do not prove inbox delivery.

## Luna and Sol capacity

Gamma allocates 250,000 tokens and 250 requests per minute to each of `gpt-6-luna` and `gpt-6.2-sol`. This uses the full South India Global Standard quota currently assigned to each model. Azure rejects the [dynamic quota](https://learn.microsoft.com/en-us/azure/foundry-classic/openai/how-to/dynamic-quota?view=foundry-classic) setting on both Global Standard deployments with `InvalidResourceProperties`. Leave `dynamic_throttling_enabled` unset. Expect `dynamic` to be null in the check below. For sustained growth, request more quota for the affected model before raising its capacity in Terraform.

Open **onehook-openai-svc → Monitoring → Metrics**. Select **Sum**, one-minute granularity and **Split by ModelDeploymentName**. Use the two deployment names above. [Terraform](../infra/chat-model-alerts.tf) evaluates each rule every minute and sends firing and recovery notifications to the existing `mr-onehook-gamma-email` group.

| Rule suffix | Azure metric | Trigger for one deployment | Severity |
| --- | --- | --- | --- |
| `requests` | `AzureOpenAIRequests` | At least 200 requests in one minute | 3 |
| `tokens` | `TokenTransaction` | At least 200,000 processed tokens in one minute | 3 |
| `throttling` | `AzureOpenAIRequests` filtered to HTTP 429 | At least one response in five minutes | 2 |

Processed tokens are a usage signal. Azure uses estimates when admitting requests, so rate limiting can occur below either warning threshold. For 429s, check short bursts, request sizes and retries before requesting more [regional quota](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/quota). Check the deployment rate limits and dynamic quota setting after a release with this read-only command.

```sh
az cognitiveservices account deployment list -g onehook-chatbot-rg -n onehook-openai-svc \
  --query "[?name=='gpt-6-luna' || name=='gpt-6.2-sol'].{model:name,units:sku.capacity,dynamic:properties.dynamicThrottlingEnabled,limits:properties.rateLimits}"
```

## Find the failing step

1. In Azure Monitor, open **Alerts** and select the incident in **onehook-chatbot-rg**. Check the affected interval in UTC, including the previous 15 minutes. Check **History** for action group activity.
2. In **Logs** in **mr-onehook-traces-gamma-ag8rob**, use the first query to find the request. If you already have the server-generated `X-OneHook-Trace-Id` response header or the Azure Pipelines failure ID, go straight to the second query. Never request prompts, screenshots of private chat, access tokens or profile identifiers.
3. Find the earliest failed child in the trace. Follow `ParentId` to `SpanId` and look for retries and recovery. A failed child can be followed by a successful request. A streaming failure can have HTTP 200 on the wire. The API row shows the final logical status.
4. Use `Revision` to check out the exact commit and build the backend. `Source` names a known compiled JavaScript module and line, when available. Use the source map in the local build to inspect the corresponding TypeScript. Compare the deployment time, model service metrics and dependency health. Reproduce with synthetic data.

```kusto
MrOneHookTrace_CL
| where TimeGenerated > ago(1h)
| where Outcome in ("failed", "degraded") or DurationMs > 10000 and Operation in ("api.public","api.member")
| project TimeGenerated, Service, Revision, Operation, Fault, Source, Status, DurationMs, TraceId
| order by TimeGenerated desc
```

```kusto
let trace = "paste-the-32-character-server-trace-id";
MrOneHookTrace_CL
| where TraceId == trace
| project TimeGenerated, Service, Operation, Outcome, Fault, Source, Status, DurationMs, SpanId, ParentId, Revision
| order by TimeGenerated asc
```

A model call followed by `output.json` or `output.reply` points to decoding or answer validation. Check `agent.repair` to see whether another generation worked. A storage event with `access` and 403 before an API 503 points to the calling identity or storage permissions. A status of zero means the step did not report an HTTP status. `rejected` includes invalid requests and permission checks. An `exception` with no source is inconclusive. Avoid inferring an exact historical cause from a later reproduction.

## What pages the operator

| Signal | When it fires | First check |
|---|---|---|
| Container Apps ingress HTTP 5xx | At least one in five minutes, checked every minute | Health probe, restart history, and recent releases. This metric also works independently of application trace ingestion. |
| Failed operations | A failed request, job, queue delivery, file task or dropped telemetry batch within 15 minutes | Trace tree and failing operation |
| Degradation | Three distinct traces per operation in 15 minutes with a recovery, selected dependency failure, provider throttling, or chat duration over 10 seconds | Provider status, errors and retry or fallback spans |
| Missing heartbeat | A missing API heartbeat, feedback recovery timer or successful erasure, handover or renewal poll over 15 minutes | Container Apps replica and job execution status, Functions timer, ingestion limits, identity grants and data collection rule |

The three log rules evaluate every five minutes and automatically resolve after Azure observes sustained recovery. A single incident can trigger both platform and application alerts. Repeated hits on the same active rule can belong to one incident. Check Azure Monitor even if an email does not arrive.

## Scope and safeguards

- Gamma alone enables the exporter. It creates random request and span IDs and ignores client trace headers. The internal feedback queue carries a server trace context so a delivery can be linked to the enqueue step. Recovery of older events can start a new trace. The API measures OneHook backend requests at its own boundary. No personal data or correlation headers are forwarded to external model or weather services for tracing.
- The table contains time, service, deployment revision, random IDs, fixed operation, outcome and fault categories, an optional code location, status and duration. It excludes chat or model content, member, match, session and ticket IDs, headers, IP addresses, file content, locations, URLs, provider messages and full stacks. Keep access to the workspace restricted. Do not turn on general request capture or forward stdout to diagnose a single request.
- The API exports asynchronously from memory every two seconds. Batches are bounded, with retry and backoff. The feedback function flushes on completion. Process termination, capacity limits and extended outages can lose spans. The workspace retains 30 days with a 0.1 GB daily ingestion threshold. Ingestion can exceed the threshold before collection stops. Azure charges can apply to ingestion and alert rules.
- Every gamma release checks server trace IDs and queries Monitor for a rejected public request, successful Luna homepage and quick member turns, a successful Sol member turn, Luna triage, and a background delivery linked to its enqueue span for the deployed revision. The verifier allows eight minutes for ingestion and reports counts only. An ingestion or permissions failure fails verification. The pipeline does not automatically roll back an already deployed package.

## Provisioning order

An operator runs [monitor-gamma.bicep](../infra/monitor-gamma.bicep) in the gamma resource group to establish the workspace, table and direct ingestion rule. Only the API and feedback identities need the Monitoring Metrics Publisher role on the rule. Run [notify-gamma.bicep](../infra/notify-gamma.bicep) with the approved receiver supplied securely. Keep email addresses out of the repository and pipeline variables. Terraform reads the non-secret ingestion endpoint and immutable rule ID. After both heartbeats arrive, install [alerts-gamma.bicep](../infra/alerts-gamma.bicep). These operator deployments use incremental mode. The pipeline cannot grant itself permissions.

Check **Logs Rows Received**, **Logs Rows Dropped**, and **Logs Transformation Errors** on the collection rule when ingestion acknowledges a request but the table has no rows. Compare event and ingestion timestamps. A newly changed rule can take time to propagate. The exporter constructs the approved fields in code. The collection rule uses a pass-through transformation so a missing optional value cannot discard an entire trace.

For a delivery drill, use a temporary low-severity rule clearly marked TEST in gamma with a harmless, bounded condition. Confirm firing, recovery and action group history. Remove the temporary rule. Avoid generating a real outage or using member data.
