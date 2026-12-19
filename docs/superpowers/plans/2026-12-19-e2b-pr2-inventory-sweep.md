# E2B PR 2: marker secret and inventory sweep (#2312)

Spec: `docs/superpowers/specs/2026-12-19-e2b-production-transport-design.md` §5.3, §5.5, §10 (PR 2).
Stacked on PR 1 (#2326: retained credential versions, orphan model).

## Coordinator rulings (2026-12-19)

- **F1, closed seam.** The sweep runs behind `E2bInventoryHost`, whose production list and
  delete are closed until PR 3 wires the brokered host route (endpoint and guarded sender).
  A closed run records `capybara.device.e2b_inventory_unavailable` once per run, plus a debug
  log. It alerts only when E2B isolated placement is configured.
- **F2, deletion.**
  - Sightings go in an org-scoped table, `device_e2b_inventory_sightings`. It has RLS, an
    erasure-catalog rule and a new fingerprint, and the erasure batches run locally.
  - The second sighting must come at least 10 min later, measured in PG time (`now()`), never by
    a replica clock.
  - (a) When the pin opens, cleanup work is staged on the pin, so the delete goes through
    `CloudRecovery` → `CloudErasureHost`.
  - (b) When the pin is released or retired, the head version sends one `DELETE`. The attempt is
    committed before the call (sighting phase `deleting`). A timeout or unclear reply becomes
    `outcome_unknown` and is never replayed blindly: the next run re-lists, and a 404 means
    deleted. On deletion, the intent goes `identified` → `deleted`.
  - At most 20 deletions per org per run, counting both paths together.
  - A per-org `LockService` lock, taken outside transactions, keeps two replicas from sweeping
    one org at once.
- **F3, markers.**
  - Sandbox marker: `m-<hex(HMAC(markerSecret, "alloc\0" ‖ id))[0..32]>`.
  - Deployment marker: `d-<hex(HMAC(markerSecret, "deploy\0" ‖ id))[0..32]>`.
  - The audit list's marker comes from the kernel. A missing secret or a failed check refuses
    every E2B transport call, and the list shows no marker. No compatibility layer.
- **Check value.** `ensureInitialized` runs in one transaction under an xact lock:
  1. Check that no `device-e2b` route, allocation or intent exists.
  2. `INSERT … ON CONFLICT DO NOTHING` on the single-row key.
  3. Re-read the row and verify it.

  It is tested with two concurrent callers.

## Tasks

1. Config `devices.e2b.markerSecret` (secret, not hot, platform-only, 32 bytes base64); config docs.
2. Migration 0294:
   - `device_e2b_marker_check`, a single row of platform state;
   - `device_e2b_inventory_sightings`, org-scoped with RLS, cascading with its allocation;
   - erasure catalog rule and fingerprint.
3. `E2bMarkers`: `sandbox(id)`, `deployment(id)`, `ready()` (fail closed), `ensureInitialized()`.
4. Switch `e2bAllocationMarker` and the isolated transport to the HMAC marker; the kernel
   supplies the audit list's marker.
5. `E2bInventory`, run by `@LockedCron("*/10 * * * *")`:
   - per route with a retained version: list by the deployment marker (100 per page, 50 pages);
   - classify allocations as alive or dead;
   - record sightings;
   - on the second sighting, take path (a) or (b) (cap 20 per org);
   - report unknown markers only;
   - metrics: `e2b_orphans{reason}`, `e2b_inventory_truncated`, `e2b_inventory_unavailable`;
   - audits: `device.cloud_orphan_found`, `device.cloud_orphan_deleted_with_head`.
6. Tests (red first), using a seam host backed by the fake E2B:
   - a clone with another secret refuses and matches nothing;
   - a clone with the same secret is reported as unknown;
   - unknown markers are reported only;
   - reserved and pending allocations are never deleted;
   - truncation;
   - two replicas;
   - the owed check: a 401 retire, then a sweep, leaves no `identified` intent once the resource
     is deleted;
   - `outcome_unknown` followed by a 404;
   - the cap across both paths;
   - concurrent `ensureInitialized`.
7. Docs: deploy README (secret backup, monitors, the one-live-database constraint), the upgrade
   restore section, the device providers skill. Changeset.

## Review rulings on #2330 (2026-12-19)

1. `E2bHost.markers` is a per-request resolver; every E2B request refuses without verified markers.
2. Unresolved DELETEs back off (10 min doubling, capped at 2^7) and take at most 5 of the org's 20
   per run; `capybara.device.e2b_orphans_outcome_unknown` counts unclear outcomes.
3. A route without an unretired head records `e2b_inventory_unavailable{reason="no_head"}`.
4. Markers match across every E2B allocation of the deployment; only the allocation's own route
   acts.
5. `claimDelete` refuses an unresolved row whose attempt is within its backoff, and every action
   rechecks `dead()` under the sighting lock.
6. The lock test holds the org lock instead of relying on two overlapping runs.
7. `ageSeconds` comes from PG time.
8. A staged sighting whose recovery ended (resource row gone) while the sandbox is still listed
   goes to path (b).
9. **Owed by PR 4:** the intent producer calls `E2bMarkers.ensureInitialized()` in the first
   create's transaction, before the credential snapshot creates the route, with a test that a
   first create on an empty deployment initializes and a create with another secret refuses.
