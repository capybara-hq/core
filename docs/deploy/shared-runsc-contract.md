# E1c shared runsc guard contract

Proposed contract for independent high-risk review before E1 implementation. Applies only
to the shared runsc overlay. Keep the dedicated userns wire format and behavior unchanged.
The [state design](shared-runsc-state.md) defines provisioning and the offline maintenance ruling.
No new daemon, Docker permission, kernel table or sandbox-visible mount is required.

## Identity and readiness

Provision a stable deployment UUID D and fresh installation UUID G in canonical lowercase
form. They are public identifiers, never authorization. A normal restart retains G.
Replacement or offline reprovisioning changes G after verified drain. Keep separate roots,
configuration, guard networks and ownership records for projects on the same Engine.

On the existing owner-header request to `GET /v1.44/info`, retain the projected
runtime facts. The shared guard adds exactly `ExtensionState: {version: 1, deployment: D,
generation: G}` on a verified 200 after identity checks and inventory reconciliation.
Construct this field locally. Discard any daemon-supplied value. Expose no host path, quota
ledger, owner secret or raw Engine metadata. Set Cache-Control to no-store. Include one
`X-Capybara-Allocation-Revision` response header with the current persistent unsigned
decimal allocation counter for this generation. Invalid identity
or incomplete reconciliation returns 503 without this field. Storage pressure alone permits
verified inspection and cleanup but refuses new allocations.

A shared client requires a fresh 200 with the exact object, numeric version and both UUIDs
matching its protected configuration and local evidence. Reject missing, duplicate, malformed,
stale or extra fields in that object, redirects, timeouts and mismatches. Check before role
isolation recovery and each new reservation. On every subsequent shared request, including
attach upgrades, cleanup, budget and session end, require single matching
`X-Capybara-Deployment` and `X-Capybara-Generation` headers alongside the existing owner
header. Reject a stale pair before side effects. Never use headers to select a tree.
The guard revalidates its own evidence on each operation. Keep the existing caller and
peer checks. A successful response grants no future authority.

## Inventory and ownership throughout a lane

The guard derives D and G from verified local state. Add fixed `.deployment` and `.generation`
labels under `com.capybara.extension-sandbox`. Persist D, G, proxy owner hash, incarnation,
lane name, reservation ID, image, class, exact mount plan and subsequently the immutable
container ID in guard-only records. Persist create intent before the daemon call. Never
accept caller labels or bind sources. Scope every lock, queue, budget, session, reservation,
vault and cleanup decision to this deployment and generation.

1. Apply both label filters and the sandbox marker to daemon startup inventory and the
   global exited/dead list. Keep the client's fixed list query and translate inside the
   guard. Validate each returned row locally before accounting or projection. Never expose,
   charge, adopt or delete another project's containers. Exclude foreign generations and
   legacy entries. Quarantine unexplained local state. A foreign object colliding with a
   local name blocks that lane without authorizing access. Incomplete inventory never
   proves absence.
2. Lists and cached records are hints. Under the lane lock immediately before start, attach,
   connection handoff, discard, stop, deletion, retry, orphan reconciliation or vault
   mutation, revalidate the protected tree and record. For existing containers freshly
   inspect by full ID and compare D, G, marker, both owners, name, incarnation, image,
   runtime, mount plan and expected state. Resolve a name only to locate an already recorded
   intent. Never act on a replacement by name. Bind a recovered create result to an ID only
   after a unique exact match. Use that ID for the operation. Recheck after queue waits and
   before forwarding an upgraded stream. Retain RPC and PG authentication.
3. Only the owning caller may attach, force-remove, cancel or end its session. The sole
   cross-owner deletion is the existing non-forced terminal sweep inside the same D and G,
   after fresh inspect still shows exited or dead. Refuse state changes and honor daemon
   conflicts. Never let a cross-owner request release a producer's stage reservation.
   Confirm removal or scoped absence by ID and rule out pending create, reuse and open
   writers before reclaiming the corresponding vault. A name lookup returning 404 is
   insufficient. Preserve uncertain state on timeout, restart or conflicting evidence.
4. Recovery repeats these rules for every owner, including startup, departed owners,
   abandoned creates, partial extraction, terminal cleanup and scratch removal. Require
   the same ownership evidence for an unmaterialized intent before touching its files.
   Never infer death from age, a missing heartbeat or a disconnected client.
   On guard restart fence old connections and revalidate active lanes before accepting
   any new stream. On identity loss close affected channels and refuse reconnects. Exclude
   old-generation records from current operations and retain their physical usage in the
   storage budget. Resolve them only through verified offline recovery of their own
   generation. Never relabel or automatically import them.

## Reservation protocol before any state write

The single existing guard is the allocator for its tree. Hold an exclusive filesystem lock
on the protected ledger across recovery and operation. Refuse a second writer or unsupported
locking semantics. Serialize decisions across all replicas and owners. Add only the exact
shared guard routes below to the proxy allowlist. Terminate them in the guard. Enforce
existing owner, size and timeout limits, strict schemas and no query strings. Never forward
these routes to Docker.

| Request | Contract |
| --- | --- |
| POST /v1.44/capybara/reservations | Body contains only `lane` (UUID from the sandbox name), `incarnation` (session UUID) and optional `postgresPort` (decimal string 1–65535). Idempotency key is D, G, owner, incarnation and lane. Reserve before opening even the PG listener. Return 201 with `reservation` (guard-generated UUID), `slot` and `sequence` (canonical unsigned decimal strings), or 200 with the same three fields on an identical live retry. Reject conflicting reuse or another claim on the same lane name with 409. |
| Existing create | Require the three grant fields in the shared create body. Match the full key, PG choice and staged digest. Persist the digest and bind the first create attempt. Reject a second launch. Reconcile an uncertain result by intent and inspect. |
| DELETE /v1.44/capybara/reservations/{uuid} | Require `slot` and `sequence` in single `X-Capybara-Slot` and `X-Capybara-Sequence` headers. The owning producer acknowledges completion only after stopping further staging, closing stage writers and removing its remaining stage files. Return 204 for a verified release or its recorded retry. Return 409 while ownership, transfer or cleanup remains unresolved. Never release a live vault through this route. |

Use 403 for ownership failures, 429 with reason `storage` for insufficient bytes, inodes or
ledger space, and 503 for unverified state. A timeout means unknown outcome. Retry the same
key and allocation revision, never write speculatively. There is no fixed replica ceiling.

Require the allocation revision from the fresh info response as a single same-named header
on reservation POST. Serialize compare-and-increment with durable grant creation. Check
for an identical live retry first, including its original revision. Otherwise only the
current counter may allocate. An outdated request with no matching live record receives
409 and cannot recreate a released grant. After a confirmed conflict obtain a fresh revision
and use a fresh lane UUID. For a lost response reconcile the original key first. Do not
blindly resubmit it under a newer revision. This counter applies only to new allocations.
Concurrent grants remain valid. Preserve the counter across restarts and refuse overflow.

Use the incremented value as the slot sequence. Reuse a slot only after verified
reclamation and durable closure. Compare the UUID, slot and sequence on create and release.
Reject stale values after reuse. A lost release response after reuse returns conflict
without changing the new charge. Never evict uncertain records to make space.

### Charging and persistence

- At provisioning set hard byte and inode limits and reserve protected recovery space,
  including a preallocated guard-only ledger with checksummed alternating records and
  sequence numbers. Reserve one slot per outstanding intent including uncertain work.
  Persist and sync each transition before acknowledging it or starting the next side effect.
  On torn or conflicting records retain the larger possible charge and block new work until
  reconciled. Never store the only copy of a charge in process memory.
- Before stage creation charge one archive up to 64 MiB rounded to allocation units, one
  scratch directory, one RPC socket and at most one PG socket plus directory growth and
  metadata. Use exclusive creation. RPC publication and vault moves preserve inodes.
  Bound every artifact count per key. Retries cannot create a second set. Account for
  parent directories and temporary files in the same reservation before creating them.
- Before any vault write validate the captured archive in bounded memory. Derive the
  extraction plan from those exact bytes and extract only that plan. Enforce 96 MiB
  unpacked and 5,000 tar entries. Charge each regular file rounded up to a filesystem
  block, all unique implicit and explicit directories, owner, vault, temporary package,
  optional PG directory, class file and guard metadata. Count one inode per new object
  plus a conservative filesystem-specific bound for directory growth, metadata and
  temporary allocations. Reject an unknown bound or any plan exceeding either budget.
  Charge stage and extraction concurrently. Transfer extraction to retained vault once
  on rename. Transfer listener charges before releasing stage credit.
- For bytes and inodes independently require outstanding maximum charges plus new charge,
  untracked usage, fixed overhead and recovery reserve to fit the hard limit. Also require
  actual allocatable space after quota and filesystem limits to cover all still-unwritten
  promises, the new charge and recovery reserve. Never count already allocated blocks as
  free. Include other generations and orphan files once. If attribution is uncertain,
  overcharge or refuse. Check both dimensions and persist one atomic decision before
  any writer proceeds. Recheck before each growth phase.

### Crash and full-disk recovery

On restart validate identity, take the lock and read the existing ledger and inventory
before any sweep or new allocation. Rebuild charges for pending, staged, extracting,
retained and releasing work. A lost reply, owner crash or stale timestamp leaves its
reservation charged. Require a verified producer close and no remaining writers, or an
offline drain proving the relevant producers stopped. Confirm daemon absence or terminal
removal and artifact deletion before returning the corresponding credit. A surviving lane
keeps its transferred socket and vault charges. Never let a new owner inherit a stale key.

At ENOSPC, EDQUOT or zero available inodes reopen existing records without creating files.
Keep new allocations closed. Allow verified cleanup using preallocated records and reserved
headroom. If a durable transition cannot complete, stop mutation and require offline recovery
or expansion. Never initialize an empty ledger over missing or corrupt state. Reconcile
again after recovery and require both reserves, room for the next allocation and a successful
bounded create, sync and unlink probe before reopening. Keep unrelated work available.
