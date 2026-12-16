# Device model P4 cleanup addendum (#1556)

**Draft for maintainer review, 2026-12-16.** Inventory at core `1e310cbea` and
plugins `0b0eb7c9`. This proposes revisions to the [December 11 P4 plan](../plans/2026-12-11-device-model-simplification-p4-cleanup.md)
against the [device model](2026-12-06-device-model-simplification-design.md).
No implementation, rollout or issue closure is implied.

## Decisions already in force

### T1 and T2 are obsolete under #1427

The December 14 amendment in §6.6 takes precedence over the deletion lists in §§6–8,
the earlier implementation decisions and the prediction of eventual removal in
[D1](2026-12-15-device-grants-without-duration-design.md). Strike the unconditional
localhost acceptance case in T10 and the corresponding deletions in T5, T7 and T9.

Direct sandbox commands may reach their own loopback. Browser requires a live grant
for that conversation and exact port on `localhost`, `127.0.0.1` or `[::1]`. Viewer
authorization, site actions and private destinations remain separate. A refusal grants
nothing. Keep independent expiry, preserve the context on a ports-only update and close
withdrawn connections before acknowledgement. Never combine conversations' ports.

Keep the SDK declaration, sensitive review key, grant/list/revoke methods, errors,
kernel table, asks, approvals, expiry worker, refresh outbox and lifecycle cleanup.
Keep Browser routes, panel, proxy enforcement, network snapshots, approval cards,
crossings and audits. No grant purge or SDK removal. Test two conversations using the
same service, ungranted and wrong ports, concurrent private access, expiry and withdrawal.

In `sandbox/device-sandbox.ts`, `ownerDeviceSandbox` already ignores org settings.
Its port flag needs provider outside capability and owner consent. Preserve current
enrollment and server consent through `PermissionFacts`, `LoopbackGrants.refusalNow`,
refresh and `service-network-authority.ts` delivery. Removing an admin field cannot
satisfy those checks. The instance fallback in `providerLayerOf` grants no such capability.

### D1 and storage stay independent of P4

D1 removes duration from owner auto decisions and conversation directories. Preserve
target, enrollment and revision checks, explicit withdrawal, exact stop evidence and
outstanding work. Keep separate approval, port and lease clocks. The
[pre-release reset](2026-12-16-device-prerelease-reset-design.md) describes a scoped
/9 route to zero residual authority before migration. It does not establish that
[cutover](../../deploy/device-grants-cutover.md) occurred or retire the
[standalone directory path](2026-12-15-device-directory-cutover-design.md).

| Existing migration | Boundary |
| --- | --- |
| 0280 | Nullable delegation and directory expiry, finite delegation start. Dated rows remain distinguishable. |
| 0281 | Resumable scoped withdrawal gates and generations with forced RLS. |
| 0282 | Erasure storage including routes, credentials, create intents, passes, cleanup and orphan evidence. |
| 0283 | Restricts execution of erasure routines. Preserve those privileges. |

[D1 T12](../plans/2026-12-15-device-grants-without-duration.md#task-12-drop-unused-columns-in-a-later-pr)
uses 0281 as a placeholder. Its six columns (delegation expiry and reminder revision,
directory expiry, binding deadline and acknowledged revision, dependency expiry) stay
here. Its own later contract depends on T11 evidence, rollback window and retiring
readers, writers and duration jobs. Those conditions belong to D1 alone.
In particular `devices/directory-cutover.ts` still locks the device and calls
`withdrawLockedDated` in `withdraw-authority.ts`. Preserve the guarded page transaction,
audit and epoch-only publication for dated directories, including rollback and replay.
Keep grant repair and worker paths. Never renumber applied SQL or reserve a number now.

## Proposed review scope for T3–5

Review A independently. B and C share one cutover because they reuse setting names.
Keep the existing writer and module names throughout.

### A. Retire the public host catalog request

Remove only `network_allowlist`, its POST `catalog-requests/network`, creation, approval
host merge, inbox projection, Platform request fields, web request action and
`?allowHost=` prefill together. Reject stale submissions (404 on the removed route).
Give an English refusal identifying the admin who controls the restriction. Keep
private destination and port asks, other catalog decisions and `org_network_allowances`
for extension `ctx.net`, including its UI and tests.

Propose removing just that kind's pending and decided rows while preserving audit
history. In fresh guarded SQL account for **both** the kind check (0115) and current
target check (0233), including enable targets. Test mixed kinds, stale decisions and
an empty network inbox on upgrade. Keep the existing admin editor until B.

### B. One public network policy for devices without an owner

Use the provider declaration `owner`, independent of who created a device. Today
`PermissionFacts.deviceSandboxFacts` still computes layered instance policy through
`effectiveDeviceSandbox`. `OperationRulesService.rulesLocked` validates an owner workspace.
Routing every device through that method would reject valid instances.

Share one pure resolution under the existing authority reads. Feed the result to
permission facts and availability, `SandboxOperationAuthority` / `operationRulesFor`,
`baselineRules`, SandboxService create/reuse/reconciliation, device and host service
baselines, previews, model context and the web. Respect the applied outer boundary.
A stale wider instance must be reconciled or withheld before use. An older narrower
instance must never be advertised as already widened.

Use §6.5 with a conservative fallback. Hot platform-only
`devices.network.mode` and `devices.network.hosts`
override stored admin `devicesNetwork: { mode, hosts }` by normal config precedence.
Resolve each field from env, file or Nacos, PG, then default, in that order.
Default to allowlist with zero hosts platform-wide, including future orgs.
Expose source and locked fields. Org `deviceNetwork: { hosts } | null` follows the
platform when absent or null. Use canonical validated public host patterns.

| Platform | Org | Effective public access |
| --- | --- | --- |
| open | null | open |
| open | [a] | [a] |
| allowlist [a,b] | null | [a,b] |
| allowlist [a,b] | [b,c] | [b] |
| allowlist [a] | [b] or [] | empty allowlist |

Intersect by coverage, retaining the narrower pattern. A wildcard covering a concrete
org host leaves only that host. Reject malformed writes and fail closed on malformed
stored data. An empty allowlist denies public access. Keep instance writes, own loopback, no outside execution
and closed metadata, link-local and host-service destinations. Refuse unsupported allowlists with
`device.provider_no_allowlist`, including empty lists. Owner devices in the same org
keep open public access and independent owner controls.

**Separate discrepancy in §6.5.** Docker declares `privateHosts: true`, E2B false.
The design envisages approved, remembered and audited private access for capable
instances. Today `operationRulesFor` returns the baseline with empty private hosts
for non-owner providers and private additions depend on `f.owner`. Public allowlists
must never confer private access. Preserve current behavior in B and explicit E2B
refusal. Recommend resolving who can approve and withdraw private access for Docker
separately, without blocking public policy cleanup or claiming §6.5 is complete.

Compare old and new effective rules under lock for org PATCH, admin PUT and config
reload. Publish the epoch, audit and owed work atomically. On narrowing revoke affected
intents, including host removals with unchanged mode. Reconcile affected running
services and instances through existing durable paths. On widening invalidate applicable
Full access consent. Mixed changes need both effects. Test admission on replica B after
A commits, in-flight and background cancellation, stale service reuse, rollback,
unaffected owners and other orgs. An epoch alone cannot stop running work.

### C. Remove obsolete controls with their consumers

- Replace `devices.network.default/ceiling` and `sandbox.limits.egress/allowHosts/orgHosts`
  with B. Remove per-device PATCH network and list additions, `devices.set-network`,
  associated previews, DTOs, device editor and layer hints. Preserve rename, keep-awake,
  resource limits and lifecycle operations. Retire the old `none` switch only with an
  explicit decision on empty-list semantics and existing restrictions.
- Remove the administrative `devices.outsideSandbox` and `devices.projectReach.ceiling`
  choices, deployment `devicesOutsideSandbox` and `devicesProjectReach`, and org
  `outsideSandbox` and `projectReach`. Reject obsolete keys. Keep allowed profiles,
  tools and git push. Retain provider declarations, per-call outside approval, machine
  switches, signed owner decisions, project bindings, directory checks, host service
  consent and stop obligations. Preserve historical event and audit decoding.
- Keep GET/PATCH org settings, security PATCH and GET/PUT admin settings consistent
  with Platform schemas and handoffs. Tokens and Platform may set or shrink an org
  list only within current authority. Reject clearing, adding latent hosts or widening
  stored or effective coverage. Only an authorized interactive admin may widen within
  the platform bound or choose follow-platform.
- In fresh numbered SQL for the joint cutover, remove only
  `devices.network_mode/network_hosts`, obsolete JSON keys and the corresponding
  deployment rows after capturing the inputs below. Preserve sibling keys,
  applied instance evidence, profiles,
  grants, withdrawals, erasure data and unrelated queue records. Test fresh and
  populated databases and idempotence. Remove helpers and error codes only after
  their last use, including isolated codecs and provider refusals.
- Update admin settings, org sandbox and security, device details, conversation facts,
  picker, loading states, client types, cache invalidation and both locales with each
  API change. Show effective access and scope to members, editing to authorized admins.
  Keep unrelated controls and resource information. Test role-specific saves, locked
  fields, stale links and retained Browser cards. Refresh config docs and exercise
  Platform parity, org isolation, web UI and i18n checks in the relevant changes.

### B/C publication and startup

Fence old replicas and writers before changing shared storage. Drain or stop wider
work before the switch. Never restart an old binary against the new shape. Ship
schema, config, API, Platform and web together. Reject retired keys in each external
source, including nested env JSON, individual env paths and shadowed file or Nacos
keys. Invalid startup input fails before publication. Reject an invalid reload as a
unit and retain the last good config. No alias or silent fallback.

1. In the one-time migration validate the `permission_config_publication` row with
   `id = 'platform'` before discarding inputs. Rebuild strict v3 in the order
   `version, outsideSandbox, allowedProfiles?, projectReach?, network, egress, orgHosts, allowHosts`. Preserve source tags (`kind`, then configured `value`) and network
   `default, ceiling`. Sort and deduplicate hosts. Match
   `AllowedProfilesSchema` exactly. Require request-approval, reject duplicates and
   order as request-approval, approve-for-me, full-access, omitting unselected entries. Verify
   lowercase SHA-256 of compact UTF-8 JSON within 64 KiB, never JSONB display text.
   Abort on corruption, unknown versions or missing publication with legacy authority.
   A valid v4 replay skips all conversion, including PG resets.
2. Stage only the verified old hash and the canonical v4 baseline for first publication
   in the migration transaction. Keep the active row intact until replaced. V4 hashes
   `version, allowedProfiles?, network` by the same rules with network `mode, hosts`
   independently tagged configured or deployment-setting. Carry configured profiles
   forward exactly. Absence stays absent, preserving PG `devicesAllowedProfiles` and
   org restrictions. Exclude PG values from the hash. Set both network sources to
   deployment-setting and replace PG `devicesNetwork` with `{mode:"allowlist",hosts:[]}`.
   Set explicit empty org lists wherever old org or device restrictions are discarded.
   Empty never follows. No automatic opening even if every existing org has an override.
3. Before normal initialization or explicit activation, consume the staged conversion
   under the platform writer lock in a separate committed transaction. CAS the
   verified v3 hash to the baseline v4 projection and fingerprint,
   publish the effects below and clear staging atomically. Failure leaves
   conversion pending and admission closed. Retry or a
   concurrent starter observes one commit. Never delete and reseed the active row.
   Only migration SQL handles v3. Runtime validation accepts v4 alone.
4. A fresh database initializes normally without activation. Matching startup or
   same-target replay repeats no effects. A different candidate reports mismatch and
   `assertCurrent` denies stale authority. Explicit `--activate-permission-config`
   requires the current v4 hash for a change. Reject a stale expected hash for a
   change or activation without a row. Rejection cannot undo conversion. A different external policy needs a separate
   intentional change. Include both new network fields and allowed profiles in
   `PERMISSION_CONFIG_PATHS`. Publish by CAS before exposing a reload locally.

Use `PermissionCeilingWrites` even when PG alone changes. For conversion treat every
ownerless device as potentially narrowed. In the publication transaction advance
authority, revoke affected intents, record audit and owe stops and instance/service
reconciliation. Invalidate affected Full consent on widening or uncertain scope,
reconcile profiles and preserve owner decisions. Withhold reuse until the applied
boundary agrees. A crash after commit resumes durable work. Test populated v3 with
configured and absent profiles, hash tampering, retired keys in each source,
empty versus absent, future orgs,
stale replicas, concurrent activation, rollback and replay through convergence.

## Permission publication inventory

At this revision the proposed three-effect `DeviceRuleWrites` would lose behavior.
The following groups cover production consumers of `PermissionCeilingWrites` under
`packages/kernel/src`, including forwarded dependencies. Paths omit `.ts`.

| Consumers | Preserve |
| --- | --- |
| `identity/settings`, `sandbox/permission-config-publication`, `orgs/settings.service`, `orgs/security-settings.service` | Platform and org locks, config publication, targeted narrowing, device consent invalidation under platform, allowed-profile reconciliation and transition records. Retire only reach-specific widening logic with C. |
| `identity/accounts`, `orgs/offboarding`, `orgs/orgs.service` | Platform lock and `publishDeviceUnderPlatform` without descendant relocking, account filters, org-wide removal. |
| `devices/devices.service`, `devices/device-projects.service`, `devices/conversation-devices`, `conversations/conversations.service` | Separate network edits from device teardown, affected project roots, root rebinding, deletion and epoch-only changes. |
| `devices/owner-lock`, `devices/owner-decisions.service`, `devices/delegations.service`, `sandbox/private-hosts` | Ordered owner lock, decision and task revisions, scoped revocation predicates including exact tags. |
| `devices/grant-repair`, `devices/grant-worker`, `devices/directory-cutover`, `devices/withdraw-authority` | Device locks, paged withdrawal, revoking versus dated epoch-only publications. |
| `dial-in/machines`, `dial-in/machine-consent`, `sandbox/device-reports`, `sandbox/permission-instance-writes` | Enrollment and instance invalidation, consent and report epoch-only updates. |
| `retention/worker`, `retention/purge-batch` | Forwarded lock-only dependency for device or root purge. |

Keep module wiring in permission authority, devices, external conversations, Git,
device reports, the directory-cutover CLI and runtime maintenance. Preserve ordered locks and locked epoch comparison at platform, org,
device and root. In `publishLocked`, false skips revocation and loopback refresh,
true revokes within scope, and a predicate selects intents while still owing refresh.
Full revision and root reset are independent. Keep started-service refresh selection,
profile fallback, uncertain outcomes, `trackExec`, background cancel-pending and
transactional `sandbox-operation-revoke` delivery. Exercise these distinctions in
grant lifecycle, directory cutover and dual-replica tests when changing callers.

## Remaining documentation and wording

- **T6 partly covered.** Both locales already use device, provider or machine wording
  for file loss, files on device, offline and connection health. Creation failure is
  generic. Fix obsolete sandbox-mode advice in `open_network_refused` and layered
  network hints with B. Keep Local Agents naming and genuine cloud cleanup warnings.
- **T7 partly covered.** Core already documents @2, conformance, tagged operations,
  Browser separation and acting-owner access. Align the repository map, sandbox and
  Platform clauses with shipped behavior. Complete extension guidance on the machine
  switch, per-service decision and `host_consent_missing`. Preserve D1 semantics.
- **T8 outstanding in plugins.** The provider skill still describes @1 despite @2
  Docker code. Update it separately for declarations, per-call rules, tag cancellation,
  instance loopback, private destination limits, unsupported allowlists and conformance.
- **T9 partial.** #2113 added nine notes across network ask-to-allow, sandbox dev tiers,
  org egress, approval-only profiles and device provider. Earlier notes already cover
  local-agents calls 1 and 3, Docker without host Python and owner project reach.
  Retain the Browser port design. Revisit remaining settings, ownerless reach, network
  requests and Docker in-place update sections against the actual changes. Mark only
  displaced claims. Preserve earlier annotations.

## Maintainer decisions requested

1. Accept A independently, including disposal of decided request rows with audits kept,
   or retain decided history read-only?
2. For B, accept coverage intersection and empty allowlist as the replacement for public
   egress off, including refusal on incapable providers? Confirm removal of per-device
   narrowing and the old admin controls in C.
3. Accept the platform-wide empty fallback and conservative B/C conversion? This
   can restrict previously open devices. The machine reset decision does not settle
   network policy.

These choices concern only the affected changes. No new release procedure, provider
contract, D1 contraction or publication-service rewrite is proposed.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.

Future implementation follows existing design and plan review, org scope and forced RLS,
transactional outbox and multi-replica lock order, immutable migrations, config precedence,
narrow-only Platform writes, owner consent and sandbox review, design components and
bilingual UI. Keep command review, abort, socket proxy isolation and the agent-docs budget.
This draft changes no repository rule.
