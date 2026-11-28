# Prompt cache write pricing by TTL

Issue #977 follows idle compaction phase 1, which records prompt-cache writes by lifetime
in conversation usage events. The super admin can enter a separate price for each lifetime.
Cost views use those prices for writes with a reported lifetime.

## Model prices

Add a JSONB object to `model_prices`, exposed as optional `cacheWritePerMTokByTtl` on the shared
HTTP and Platform price input and output. Keys are positive safe-integer seconds in canonical
decimal form. The existing per-million-token price bounds apply to the values, and zero means free.
An omitted map leaves saved tier prices in place on update. An explicit empty map clears the tier
prices, and reads omit empty maps. Existing rows start empty. Deleting a model price removes all
its rates.

The model price table displays configured rates in the cache-write column. The inline chat price
editor shows the provider's declared lifetimes and any previously saved lifetimes. Blank fields
inherit the generic cache-write rate, then the input rate. Platform prices are estimates in the
deployment currency. The platform operator supplies all rates.

## Usage and cost

Price valid per-call breakdowns by lifetime. Missing or invalid per-call breakdowns use the generic
cache-write rate, then the input price. Live and historical conversations are priced when read
using the same price table as before. The admin overview aggregates by day, org, provider, model,
and lifetime. For a group that mixes classified and unclassified writes, the unclassified remainder
uses the generic fallback. The overview's total token counts, cost visibility, and currency follow
the existing rules. Eval trajectories use each call's breakdown. New eval case plans retain
classified writes to estimate replay cost. Older plans use the generic fallback.

Conversation usage adds an optional, sorted breakdown of the classified writes, including writes
from descendant conversations. Its total includes unclassified writes. Model usage rows outside
conversations can store a validated breakdown for usage reporting. The existing billing rules for
embeddings and image generation apply.

## AGENTS.md rules touched

- Migrations are additive, idempotent, and immutable after merge.
- Kernel writes use the existing transaction and super-admin authorization. HTTP and Platform
  share the input schema.
- Conversation usage events remain the source for conversation costs. The change reads usage and
  changes no model-visible input.
- The web uses design components and the existing mutation and query cache. UI labels are in
  English and Chinese.
- Tests cover cost calculations, HTTP validation, grouped usage and the web editor.
