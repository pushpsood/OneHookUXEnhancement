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
    opt Failure, repetition or ambiguous follow-up
        Planner->>Quick: Classify response and reflect
        Quick-->>Planner: Guidance and corrective next act
    end
    par If advice or clarification would help
        Planner->>Quick: Preference editor or chitchat proposal
    and If the member wants profiles
        Planner->>State: Verify matching is on
        Planner->>Matching: IAM signature, member proof and bounded terms
        Matching->>DB: Stored location, reciprocal filters, optional affinity
        Matching-->>Planner: Up to five eligible profiles and a view pass
        Planner->>Advisor: Order anonymous indexes and consider one exception
        Advisor-->>Planner: Indexes only
    end
    Planner->>Planner: Choose one response and validate cards
    Planner->>Memory: Update bounded preferences and strategy
    Planner-->>App: Reply and live cards, valid for five minutes
    opt A main picture is available
        App->>Profile: First picture key, THUMBNAIL size and the card's matching pass
        Profile-->>App: Short-lived link to the approved crop or unavailable
    end
    opt Member opens a card
        App->>Profile: Existing read with viewer-bound pass
        Profile-->>App: Scrollable read-only preview or unavailable
    end
    App->>API: Include opaque interaction receipts on next personal turn
```

## Act planning

This adapts the [MACRS planning and reflection framework](https://arxiv.org/abs/2402.01135). The application enforces authorization and budgets. The table shows the deployments configured for Gamma. Other stages use their configured member models.

| Component | Execution | Decision or result |
| --- | --- | --- |
| Orchestrator | TypeScript rules and a bounded strategy history | Select one, two or three responders and one final act. Only an affirmative profile request authorizes retrieval. |
| Preference editor | Deterministic term extraction and GPT-6 Luna | Update known likes, dislikes and relative height preferences. Ask one focused question when a goal is unclear. |
| Chitchat | GPT-6 Luna | Acknowledge reactions, give space or pause suggestions. Other tasks return to the normal chat router. |
| Feedback classifier and reflection | Rules, then GPT-6 Luna on failure or ambiguity | Classify the reaction, propose responder guidance and record a corrective act. This uses an existing model with a separate prompt. No classifier was trained. |
| Retrieval | Matching, PostgreSQL, PostGIS and pgvector | Apply existing account, exposure eligibility, block, visibility, prior swipe, capacity, age, radius and reciprocal dealbreaker checks. Use exact taxonomy matches where available. Other supported terms use the configured Titan embedding service. |
| Recommender | GPT-6.2 Sol | Rank anonymous candidate indexes. Approve at most one candidate outside nonmandatory preferences. Matching provides the reason and the names of differing preferences. |

The planner can consult the recommender alone for a broad request, add the editor for a targeted request, or consult all three after skips followed by “Show me more”. An explicit rejection without a new request yields a question or a pause. The servers cap the response at five unique profiles, and the apps independently cap rendering at five. An explicit single-profile request lowers the output cap to one.

The recommendation path uses one shared 6.5-second model and retrieval signal, at most four chat completions with no model retries, and at most one Matching call. Independent responders run concurrently. The State check and memory operations also have their own transport limits. A missing view pass produces no cards. If ranking is unavailable the server can show in-policy candidates in Matching order. A provider safety refusal withholds the reply.

## Learning and privacy

- An explicit preference outweighs browsing behavior. “I don’t like short girls” creates a direction toward taller profiles. The system assigns no height cutoff. A precise height range in Matching stays subject to that member’s dealbreaker setting.
- Recent connections contribute only repeated interest overlap across at least two past partners within 90 days. Matching excludes blocks from this aggregate. Names, history rows, location, user IDs, passes and reverse preferences are omitted from ranking prompts.
- Matching looks up only the first picture of each shortlisted member in one query. The key stays out of model prompts and learning memory. Loading the thumbnail sends no learning signal. If the photo is missing or access fails, the initial or placeholder stays visible.
- A random receipt links a card to its member. An open contributes one point, a preview still open after ten seconds contributes two, and a skip contributes minus three. The strongest reaction replaces the earlier one. An ignored card is neutral. The next personal text turn carries up to 15 events. Closing the app first can lose unsent events.
- Match memory keeps eight likes and eight dislikes, 16 weighted interests, six outcomes, three strategy lessons and at most 20 recent card references. The ten-minute reference window uses hashes for suppression and is pruned when processing another turn. It shares the existing preference blob and its 90-day inactivity expiry. Saved chat history has separate retention.
- The failure check uses explicit negatives, repeated lack of progress, skipped profiles and a model classification of unclear responses. Lessons link the last act and outcome to a concrete strategy such as changing the activity, asking about a tradeoff or pausing. Later agent prompts carry the lesson and recent outcomes. This is inference-time adaptation.
- “Show my memory”, “Disable match learning”, “Enable match learning” and “Forget my memory” manage personalization. Turning off learning clears learned signals and stops the history boost. A new chat still uses active Matching eligibility. Profile cards and passes are omitted from saved transcripts and replay. A fresh prompt is required to refresh them.

## Release checks

1. Deploy the Matching route and its exact IAM grant together. The internal operation is `POST /matching/internal/recommendations`. It requires the Mr. OneHook service signature and a verified member token. Only Matching knows the stored coordinates.
2. Deploy the chat service and update web, iOS and Android with the additive contract. The checked-in compatibility bindings bridge the published SDK versions. Regenerate the Matching binding with `node backend/scripts/matching-binding.mjs` after the sibling API model build. Retire the overlays when the published clients include the fields.
3. With disposable members, request hiking matches and verify the chat shows up to five cards. Check the network for a single member turn, no client deck request, and a matching-profile read only when opening a preview. Verify no swipe or preference write occurs.
4. Verify a block, paused capacity and a reciprocal dealbreaker independently. A nonmandatory difference requires explicit approval from the recommender and a visible note on that card. Check disabled learning, repeated skips, an unrelated date-planning turn, expiry, history restoration and duplicate turn IDs.
