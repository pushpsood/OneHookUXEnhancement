# Mr OneHook documentation

[Run the API locally](../README.md#local-development) · [Find the code](../README.md#project-structure) · [Read the API reference](../README.md#api-endpoints)

## Member experience

| Question | Guide |
| --- | --- |
| How does a request reach a specialist? | [Member turns, authorized context and retries](agent.md) · [Routing and response checks](feedback-and-guardrails.md) |
| How does Mr OneHook suggest profiles and learn from Skip? | [Recommendation flow and privacy](recommendations.md) · [MACRS planning decisions](macrs-planner.md) |
| What can a member save or upload? | [Pro, plans and attachments](mr-onehook-pro.md) · [Session limits](../README.md#plan-based-chat-sessions) |
| What happens when a member rates an answer? | [Feedback resolution](feedback-resolution.md) · [Engineering review](../automation/review/README.md) |
| How are location and weather handled? | [Geography data and forecast decisions](../backend/data/README.md) |

## Integration and operations

- [Client SDK](../sdk/README.md) covers the generated operations and examples.
- [Service authentication](../README.md#trust-boundaries) and [message certificates](../README.md#message-certificates) describe the trust boundaries for member context.
- [Gamma storage](gamma-member-storage.md) covers persistence, migration and rollback. [Account deletion](../README.md#account-deletion-userdeleted) covers erasure.
- [Azure Pipelines](azure-pipelines.md) covers checks and releases. [Gamma workloads](../serverless/README.md) covers the running containers, jobs and Functions.
- [Gamma monitoring](gamma-monitoring.md) explains how to investigate failures.

## History

The [original contextual AI plan](history/contextual-ai-implementation-plan.md) records early design choices. Use the [Smithy model](../sdk/model/mr-onehook.smithy) for the current API.
