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
lane name, reservation UUID, slot, sequence, image, class, exact mount plan and the immutable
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

### Known IDs and uncertain creates

Once the client knows the container ID, every target-specific request (including normal
teardown, abort and deferred retries) uses only that full 64-character lowercase hex ID.
Persist it in the cleanup obligation. Never substitute the sandbox name, a prefix or a
reservation cancellation after learning the ID. The shared guard rejects name-based
container deletion. Keep the exact existing ID-based owner-force and non-forced terminal
queries. Likewise the guard always acts by full ID once known, even if the client lost
the response.

For an unknown create outcome use the cancellation route below. Bind the original canonical
create request, including name, digest, incarnation, class, priority, PG choice, runtime and
grant triple, to the durable intent before Docker dispatch. Include guard-derived reservation,
slot and sequence labels in addition to D and G so even identical launches by the same
owner remain distinguishable. Check them on every inspect. Never publish those labels
in the projected terminal list.

Under the lane lock require the original D, G, owner, reservation UUID, slot, sequence
and exact intent. A cancellation that wins before dispatch durably fences that exact create
against a late request. If the guard has no intent yet, require a matching open grant and
record the supplied original request as cancelled before acknowledging. After dispatch,
reconcile the original intent. A name can locate a candidate only. Reinspect its full ID,
match the complete guard record and labels, persist the binding and remove only by that ID.
A pending create or an ambiguous absence stays charged and returns 409. A late cancellation
after slot or name reuse cannot resolve to the successor. Reject a mismatched intent with
409 and a foreign owner with 403. An exact retry of a recorded completed cancellation may
return 204 without touching Docker. Cancellation alone never releases producer storage.

## Reservation protocol before any state write

The single existing guard is the allocator for its tree. Hold an exclusive filesystem lock
on the protected ledger across recovery and operation. Refuse a second writer or unsupported
locking semantics. Serialize decisions across all replicas and owners. Add only the exact
reservation routes below to the proxy allowlist. Terminate them in the guard. Enforce
existing owner, size and timeout limits and strict schemas. Never forward reservation
requests to Docker.

In both `docker/extension-engine-proxy/haproxy.cfg` and
`packages/testing/isolation/extension-engine-proxy.haproxy.cfg`, match the exact method
and **entire raw origin-form request target** together before normalization. Repeat the
same check in the guard. Match the three reservation targets in the table literally with
each `{uuid}` replaced by lowercase hex in the exact 8-4-4-4-12 hyphenated form. Anchor
both ends. Reject queries (even a bare question mark), fragments, absolute URLs, escapes,
duplicate or trailing slashes, suffixes, uppercase and malformed IDs at the proxy with
403 before dispatch. No generic path-only rule may admit them. Generate only canonical
UUIDs. The existing container create and ID routes keep their own fixed query contracts.

| Request | Contract |
| --- | --- |
| POST /v1.44/capybara/reservations | Body contains only `lane` (UUID from the sandbox name), `incarnation` (session UUID) and optional `postgresPort` (decimal string 1–65535). Idempotency key is D, G, owner, incarnation and lane. Reserve before opening even the PG listener. Return 201 with `reservation` (guard-generated UUID), `slot` and `sequence` (canonical unsigned decimal strings), or 200 with the same three fields on an identical live retry. Reject conflicting reuse or another claim on the same lane name with 409. |
| POST /v1.44/capybara/reservations/{uuid}/cancel | Body contains only `name` and `create`, the original sandbox name and exact original shared create object. Require the UUID in both target and object and the same slot and sequence headers as DELETE. Apply the uncertain-create rules above. Return 204 only after verified cancellation. |
| Existing create | Require the three grant fields in the shared create body. Match the full key, PG choice and staged digest. Persist the digest and bind the first create attempt. Reject a second launch. Reconcile an uncertain result by intent and inspect. |
| DELETE /v1.44/capybara/reservations/{uuid} | Require `slot` and `sequence` in single `X-Capybara-Slot` and `X-Capybara-Sequence` headers. The owning producer acknowledges completion only after stopping further staging, closing stage writers and removing its remaining stage files. Return 204 for a verified release or its recorded retry. Return 409 while ownership, transfer or cleanup remains unresolved. Never release a live vault through this route. |

### Capacity and retry contract

Use 403 for ownership failures. On reservation POST or the storage expansion phase of
shared create, insufficient verified bytes, inodes or ledger slots before the requested
allocation returns HTTP 429, `Content-Type: application/json`, `Cache-Control: no-store`,
`Retry-After: 1` and exactly this JSON object.

```json
{"code":"extension_sandbox_capacity","kind":"storage","limit":1073741824,"resource":"bytes","message":"Extension sandbox storage capacity reached"}
```

Only `resource` and `limit` vary. Resource is `bytes`, `inodes` or `slots` in that precedence
when several are exhausted. Limit is the corresponding positive safe integer admission
ceiling after protected reserves, in the named units. Reject zero or unrepresentable
configured ceilings at preflight. Clients validate status, route, media type and all fields.
Malformed replies fail closed. A 429 guarantees no Docker create was dispatched for that
attempt. A refused initial reservation authorizes no writes. On expansion refusal keep
existing charges through verified cleanup and close that attempt before retrying.

Do not retry in the transport. A demand scheduler may make a fresh attempt with a new lane
and fresh revision after at least one second, with bounded backoff inside the original
deadline and cancellation budget. Otherwise return storage pressure. Drop prewarm on
pressure. Never retry cleanup as a launch. Keep the existing create-only 503 capacity
contract for `launches`, `sandboxes` and `budget`. Unverified identity, ledger uncertainty
or incomplete recovery returns 503 without a capacity code and requires revalidation.
Never convert those failures or an ambiguous post-write error into 429. A timeout is
an unknown outcome. Reconcile the original grant or intent before any new work.

### Grant sequencing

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

### RPC scratch ownership

When committing the grant, record the **only** scratch basename for that reservation,
`.rpc-tmp-` plus its UUID with hyphens removed (32 lowercase hex digits). Bind it to D, G,
owner, lane, incarnation, slot and sequence in the same synced record. Reject a collision
with a recorded or existing path. Return the grant only after that commit. An identical
retry refers to the same path. The producer creates it once with exclusive, non-recursive
mkdir, enforces 0700 and verifies ownership and inode before listening on `s`. Never adopt
an existing directory or choose another suffix. Publish only to the recorded RPC leaf
with no replacement. Keep the same listener through publication.

Disable age-based scratch scanning and recursive deletion in shared mode. A grant covers
the empty directory, private listener, published listener and transitions between them.
A different replica, even with the same UID, cannot reclaim any of these through recovery.
On interruption reconcile the recorded names and identities. Require producer closure or
a verified offline drain before reclaiming abandoned paths. If a private directory cannot
be inspected safely, leave it charged for offline recovery. Never infer ownership from
the basename, mtime or absence of a container.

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
  Charge stage and extraction concurrently. Transfer extraction and listeners to the
  retained vault only after the durability barrier below. Never release stage credit early.
- For bytes and inodes independently require outstanding maximum charges plus new charge,
  untracked usage, fixed overhead and recovery reserve to fit the hard limit. Also require
  actual allocatable space after quota and filesystem limits to cover all still-unwritten
  promises, the new charge and recovery reserve. Never count already allocated blocks as
  free. Include other generations and orphan files once. If attribution is uncertain,
  overcharge or refuse. Check both dimensions and persist one atomic decision before
  any writer proceeds. Recheck before each growth phase.

### Durability barrier for namespace changes

1. Before authorizing a producer or acting itself, the guard persists and syncs the exact
   operation intent, protected parent identities, source and destination, expected inode
   when known and conservative charges. The durable grant includes the ordered scratch
   creation, listen, publication and removal plan. Record vault moves, unlinks and directory
   removals before performing them. Include error paths and recursive cleanup as explicit
   child operations. A release request alone proves no deletion.
2. Under the ownership lock recheck identities, perform the authorized change without
   following links or replacing another entry, then verify the result. Sync new file data
   before publication. After rename fsync **both** source and destination parent directories
   (once if identical). After mkdir, unlink or rmdir fsync the containing directory.
   For nested removal sync each changed directory before removing it, then its parent.
3. The producer syncs the private scratch directory after listener creation and after
   publication, syncs stage, removes the empty scratch directory and syncs stage again.
   It must complete these steps before handing off the published listener. The guard
   independently verifies the published inode and absence of scratch, then opens and
   syncs stage itself. It never needs access inside a surviving 0700 directory. An
   unresolved private subtree prevents release. For every guard-visible move or removal,
   including producer cleanup, the guard independently verifies the final entries and
   syncs all affected surviving parents itself. Never trust a client acknowledgement alone.
4. Only after these checks persist and sync the transfer or release, then acknowledge
   and reuse capacity. On any error, crash or uncertain directory durability retain the
   larger charge in **each** dimension, covering both locations when both may consume
   space. Reconcile the durable intent against actual directories on restart. Reapply
   barriers before completing a transition. Never issue credit twice or treat a rolled-back
   directory change as a completed cleanup.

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
