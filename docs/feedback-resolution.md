# Gamma feedback operations

A new rated reply creates a separate record. Retries share the same encrypted revision. The vote is final. A single explanation can be appended within five minutes, with one two-minute typing extension. No drafts are collected.

For personal chat, the encrypted record includes the redacted rated question, answer, eligible recent context and any note. Files, partner messages, urgent support and memory command content stay excluded. The original chat remains independently deletable. Account erasure includes all feedback objects.

The winning write creates a pending copy and two authenticated encrypted replicas under the member erasure prefix. Replicas share an Azure storage account and key. This covers object loss and corruption. Account-wide loss and loss of the key require storage disaster recovery. Keep versioned keys accessible to the recovery worker. Never log a receipt or include it in Boards, GitHub, email or Admin.

The five-minute recovery job repairs missing publishes, expired leases and broken copies. It checks completed open records in hourly rotation. If neither copy authenticates, keep the ticket open. Check the Gamma feedback recovery failure in Azure Monitor, storage connectivity, access and key availability. Restore a valid revision in the member partition if required. The next successful check clears the fault. Never reconstruct a message from the model.

* Resolved requires verified release and replay evidence. A later report is a new case. A verified revert can reopen the affected case.
* Probable resolution requires a working control, a reproduced failure and a passing replay on a different Gamma revision with corroborating assessments. Reassess daily for recurrence and request a decision after 14 days. Time alone cannot resolve it.
* Developer intervention required indicates a blocked investigation, an engineering decision, or a verification gap. Send structured guidance if available. Engineering automation reserves up to 18 calls, 240,000 tokens and 18 runs per case over three cycles. UTC shared limits are 360 calls and 4.8M reserved tokens per day, 3,600 calls and 48M per month. Intake classification and initial diagnosis run separately. These are usage limits, not a currency estimate.

A portal super-admin can request manual closure with a reason. Closing suspends automation. The worker checks the exact owned PR, leaves shared PRs alone, closes the matching Board and verifies Done. Until that succeeds the intent is retried and the evidence remains protected. Positive acknowledgements without engineering work can complete locally. Manual decisions remain separate from automated fix metrics. The cleanup timer overwrites encrypted replicas only after synchronization. Immutable ratings and the audit record remain.
