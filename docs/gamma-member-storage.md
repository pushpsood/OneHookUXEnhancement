# Gamma member data

The Gamma Container Apps deployment enables `ONEHOOK_GAMMA_HYBRID=v1` on the API, media and erasure jobs. Stage, storage account and container must all match Gamma. Production has no deployment step, keys or configuration for this store.

| Data | Authoritative store | Protection and lifetime |
|---|---|---|
| Saved conversations | Cosmos DB for NoSQL, serverless, South India | Per-member directory and immutable encrypted exchange pairs. An ETag-conditional batch enforces ordering, uniqueness and quota. Gamma keeps 50 messages per chat for 30 days of inactivity. |
| Member memory, actions and request journal | Same partition | Sealed payloads. Memory carries its own expiry. Actions have five-minute validity. Journal TTL is one day. |
| Files | Private Blob container | Content and metadata encrypted separately. Moving an upload to saved storage re-encrypts it under the destination path. |
| Feedback and investigations | Existing Blob inbox and queue | Keep the single conditional intake and worker lifecycle. Proofs, explanations and investigation evidence use their existing sealed format. Chat deletion waits for negative feedback intake. Deleting a chat does not remove its feedback. |
| Product context, plan and usage data | Existing Blob, table and backend services | No migration. |

AES-256-GCM uses a random nonce and authenticates the version, member partition, document type and ID or the exact file path. Only opaque lookup keys, record kind, TTL, expiry hour and service metadata are needed for routing and cleanup. No plaintext index. The API warms the database connection and keeps key material in memory. It caches at most 8 MiB of encrypted recent answers for 45 seconds. Every cache hit requires an authenticated Cosmos directory read and an exact version and session match. Media can only read the file secret. The account eraser needs no key. Never overwrite a versioned secret. A future rotation must add a new version label and retain readers for existing data.

## Bootstrap and release

1. Run `az deployment group create -g onehook-chatbot-rg --template-file serverless/state-gamma.bicep` with the Gamma provisioning identity. Run `python3 serverless/create-gamma-keys.py` once, serially, on the initial empty deployment. A missing key on a populated deployment is an incident. Recover the original protected key.
2. Repeat the deployment with `--parameters authorizeMedia=true`. Verify the original attachment prefixes are empty before the first cutover. The hybrid reader rejects unsealed uploads. Drain legacy writers, including file jobs.
3. Run Azure Pipelines validation. The main release goes to Gamma. The authenticated live suite requires the hybrid response header for saved sessions. The first access imports each legacy partition. A conditional transaction seals the whole partition with a manifest, then verifies ciphertext digests and authenticates each item before ETag-conditional source removal. Interrupted cleanup resumes on access. An import above 100 operations or 1.9 MB stops with the source intact and requires a separately planned offline move.
4. From /opt/onehook on the active Gamma API, run the reviewed scripts via `node -e` using the existing workload identity. Use `scripts/gamma-state-check.cjs` for synthetic migration, contention, files, rollback, fencing and erasure. Run `scripts/gamma-state-benchmark.cjs` with argument `cosmos` for 300 saved turns across 12 isolated members. Add `full` as the second argument to include member memory and retry journal operations. Argument `blob` exercises the original adapter with synthetic data only. `scripts/gamma-state-import.cjs` reports remaining source counts. Supply `migrate` only after comparison and live checks to finish inactive partitions. This writes an authenticated completion marker after scanning for unfinished imports. Replicas pick it up during startup or within five minutes, then skip legacy lookups.
5. Reads enforce expiry immediately. API replicas check indexed expiry hours every 15 minutes for inactive conversations. The erasure job deletes both stores on account removal. An error is retryable, never an implicit fallback to an older copy.

## Offline rollback

Stop writers, scheduled erasure and cleanup before converting stores. Keep the hybrid revision and both keys. Invalidate the cutover marker at `state-control/cutover-v1` and restart all replicas before any return to legacy writes. Enumerate every partition, including journal-only members. Pass its complete rows from `db.partition(pk)` to `exportEncrypted(container, sessions.docs, pk, rows)`. A mismatch, pending migration or live fence blocks export. Verify the sealed Blob reader before explicitly selecting `encrypted-blob-v1` on the API. Keep file encryption enabled. Do not direct traffic to a pre-encryption image. Once rollback accepts writes, the old Cosmos copy is stale. Reconcile it offline before another cutover. The reverse-copy test never changes the active store.

## Comparison method

Measure the same 12 synthetic members, one seed exchange each, 25 saved turns each, 60 listings and a 50-message cap. Include representative feedback proofs. Exclude model time, authentication, cold process startup, setup and teardown. Collect medians, p95 and p99 for read, append, listing and read through append. Use the SDK's actual request charges for Cosmos batches and queries. Blob counts are logical calls. This does not estimate a complete monthly bill.

South India public USD price inputs from the [Azure Retail Prices API](https://learn.microsoft.com/en-us/rest/api/cost-management/retail-prices/azure-retail-prices) are $0.352 per million serverless RUs, $0.26/GB-month Cosmos data, $0.0238/GB-month hot LRS Blob, $0.004/10,000 Blob reads, $0.05/10,000 writes or lists, and $0.03/10,000 standard Key Vault operations. Include storage volume, indexes, migration, retention sweeps, cold key reads, retries, other services and contracted discounts separately.
