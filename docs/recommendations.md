# Profile suggestions inside Mr. OneHook

A signed-in member can ask “Find me someone who enjoys hiking”, open a profile, skip it, ask for another suggestion or switch topics. The existing member chat endpoint owns the turn. The apps never request a deck, set a search location, rank people, or send a swipe for these actions.

```mermaid
sequenceDiagram
    actor Member
    participant App as Personal chat
    participant API as Mr. OneHook
    participant Memory as Member memory
    participant Planner as Act planner
    participant Quick as Luna
    participant State
    participant Matching
    participant DB as PostgreSQL
    participant Advisor as Sol
    participant Profile
    Member->>App: Find someone who likes hiking
    App->>API: Authenticated turn and optional interactions
    API->>API: Check scope, safety, quota and idempotency
    API->>Memory: Read member preferences and recent outcomes
    API->>Planner: Interpret request and known signals
    opt Mixed goals, failure, repetition or ambiguous follow-up
        Planner->>Quick: Reflect and select allowed responders
        Quick-->>Planner: Roles, individual guidance and a planner lesson
    end
    par If advice or clarification would help
        Planner->>Quick: One call for the requested editor and chitchat drafts
    and If the member wants profiles
        Planner->>State: Verify matching is on
        Planner->>Matching: IAM signature, member proof and bounded terms
        Matching->>DB: Stored location, reciprocal filters, optional affinity
        Matching-->>Planner: Up to five eligible profiles and a view pass
        Planner->>Advisor: Order anonymous indexes and consider one exception
        Advisor-->>Planner: Indexes only
    end
    Planner->>Planner: Filter proposals, validate cards and check the pass
    opt Multiple valid proposals
        Planner->>Quick: Compare drafts and anonymous evidence
        Quick-->>Planner: One proposal ID and a reason code
    end
    Planner->>Memory: Commit the selected act, impressions and feedback after saving
    Planner-->>App: Reply and live cards, valid for five minutes
    opt A main picture is available
        App->>Profile: First picture key, THUMBNAIL size and the card's matching pass
        Profile-->>App: Short-lived link to the approved crop or unavailable
    end
    opt Member opens a card
        App->>Profile: Existing read with viewer-bound pass
        Profile-->>App: Scrollable read-only preview or unavailable
    end
    App->>App: Persist opaque receipt and action for the signed-in member
    App->>API: SubmitRecommendationEvents immediately
    API->>Memory: Upgrade only stronger reactions with a conditional write
    API-->>App: Acknowledge committed or ineligible events
    App->>App: Remove only the acknowledged batch
    opt Offline or lost reply
        App->>API: Retry from the queue while the receipt is valid
    end
```

## Follow-up requests

After “Find me someone who enjoys hiking”, the active personal conversation can carry the search topic to “Show just one”. The server caps the result at one card. The same words outside a recommendation conversation do not authorize a lookup. A new task such as “Show me more date ideas” returns to the normal router. “I would rather not see profiles” ends suggestions without a lookup. The planner cannot override that decision.

See the [planner decision record and acceptance cases](macrs-planner-proposal.md) for the implementation choices and evaluation plan.

## MACRS 2.0 act planning

This adapts the [MACRS planning and reflection framework](https://arxiv.org/abs/2402.01135). The application enforces authorization and budgets. The table shows the deployments configured for Gamma. Other stages use their configured member models.

| Component | Execution | Decision or result |
| --- | --- | --- |
| Orchestrator | Server policy and GPT-6 Luna | Serve clear requests directly. For contested turns, Luna selects permitted responders. A second Luna call chooses between validated drafts by ID. Only an affirmative profile request authorizes retrieval. |
| Preference editor | Deterministic term extraction and GPT-6 Luna | Update known likes, dislikes and relative height preferences. Ask one focused question when a goal is unclear. |
| Chitchat | GPT-6 Luna | Acknowledge reactions, give space or pause suggestions. Other tasks return to the normal chat router. |
| Feedback classifier and reflection | Rules, then GPT-6 Luna on failure or ambiguity | Classify the reaction, propose responder guidance and record a corrective act. This uses an existing model with a separate prompt. No classifier was trained. |
| Retrieval | Matching, PostgreSQL, PostGIS and pgvector | Apply existing account, exposure eligibility, block, visibility, prior swipe, capacity, age, radius and reciprocal dealbreaker checks. Use exact taxonomy matches where available. Other supported terms use the configured Titan embedding service. |
| Recommender | GPT-6.2 Sol | Rank anonymous candidate indexes. Approve at most one candidate outside nonmandatory preferences. Matching provides the reason and the names of differing preferences. |

A clear interest request runs only the recommender. A correction can use just the editor. An explicit stop ends the flow without inference. A skip followed by “Show me more” may involve all three responders. When both text roles run, Luna drafts two separate alternatives in one completion, concurrent with the State, Matching and Sol branch. Luna sees no profile credentials or identities. It compares actual proposals, recent delivered acts, anonymized card tags and conditional lessons. It cannot rewrite a response, change a shortlist or initiate another search.

One valid proposal bypasses selection. Invalid selection falls back to a grounded shortlist or an available focused question or acknowledgement. An unavailable service reports its status. If Sol fails, only in-preference candidates can use Matching order. Safety refusals withhold the response. A missing pass produces no cards. The server caps results at the requested count up to five and permits at most one explicitly approved soft exception. Explicitly strict requests suppress all exceptions.

One shared 6.5-second deadline covers planning, drafting, State and retrieval, ranking and selection. Each turn allows at most one Matching request and four chat completions with no retries. Reflection gets up to 1.5 seconds and competing drafts leave 1.25 seconds for selection. Output ceilings are 190 tokens for planning, 155 for text alternatives, 600 for ranking and 60 for selection. Track stage time, actual token usage, draft count and chosen role. The limits are ceilings. A four-call turn has three sequential stages, so validate end-to-end latency separately.

## Learning and privacy

- An explicit preference outweighs browsing behavior. “I don’t like short girls” creates a direction toward taller profiles. The system assigns no height cutoff. A precise height range in Matching stays subject to that member’s dealbreaker setting.
- Recent connections contribute only repeated interest overlap across at least two past partners within 90 days. Matching excludes blocks from this aggregate. Names, history rows, location, user IDs, passes and reverse preferences are omitted from ranking prompts.
- Matching looks up only the first picture of each shortlisted member in one query. The key stays out of model prompts and learning memory. Loading the thumbnail sends no learning signal. If the photo is missing or access fails, the initial or placeholder stays visible.
- A random receipt links a card to its member. An open contributes one point, a preview still open after ten seconds contributes two, and a skip contributes minus three. The strongest reaction replaces the earlier one. An ignored card is neutral. Web, iOS and Android persist the opaque action before sending it to `POST /api/member/product-connection-chat/recommendation-events`. A batch holds 1–15 events. With a missing acknowledgement, retry with backoff and resume on the same member’s next launch. Keep local events for at most ten minutes. The server accepts only its own unexpired receipts and never restores cleared or disabled memory. Expired, duplicate, unknown and weaker actions are acknowledged without a write. A new skip is available to the next planning turn. Older clients can still send actions with a personal message. Clearing local data or remaining offline through receipt expiry can discard pending events.
- Match memory keeps eight likes and eight dislikes, 16 weighted interests, six outcomes, three strategy lessons and at most 20 recent card references. The ten-minute reference window uses hashes for suppression and is pruned when processing another turn. It shares the existing preference record and its 90-day inactivity expiry. Gamma uses [encrypted Cosmos DB](gamma-member-storage.md). Only selected suggestions receive receipts. A stale preference write loses to a concurrent edit or erasure. Saved chat history has separate retention.
- The failure check uses explicit negatives, repeated lack of progress, skipped profiles and a model classification of unclear responses. Lessons link the last act and outcome to a concrete strategy such as changing the activity, asking about a tradeoff or pausing. The six most recent delivered actions store bounded topic codes, question type, result and reaction. Each lesson holds separate role guidance and a corrective next act, scoped to the current goal and active conversation. Later prompts include recent actions and applicable lessons. This is inference-time adaptation.
- “Show my memory”, “Disable match learning”, “Enable match learning” and “Forget my memory” manage personalization. Turning off learning clears learned signals and stops the history boost. A new chat still uses active Matching eligibility. Profile cards and passes are omitted from saved transcripts and replay. A fresh prompt is required to refresh them.

## Release checks

1. Deploy the Matching route and its exact IAM grant together. The internal operation is `POST /matching/internal/recommendations`. It requires the Mr. OneHook service signature and a verified member token. Only Matching knows the stored coordinates.
2. Deploy the chat service and update web, iOS and Android with the additive contract. The checked-in compatibility bindings bridge the published SDK versions. Regenerate the Matching binding with `node backend/scripts/matching-binding.mjs` after the sibling API model build. Retire the overlays when the published clients include the fields.
3. With disposable members, request hiking matches and verify the chat shows up to five cards. Check the network for a single member turn, no client deck request, and a matching-profile read only when opening a preview. Verify no swipe or preference write occurs.
4. Verify a block, paused capacity and a reciprocal dealbreaker independently. A nonmandatory difference requires explicit approval from the recommender and a visible note on that card. Check disabled learning, repeated skips, an unrelated date-planning turn, expiry, history restoration and duplicate turn IDs.
