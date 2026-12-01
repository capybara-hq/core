# Org security ceilings

**Status:** proposed for maintainer review. Tracking issue [#1192](https://github.com/capybara-hq/core/issues/1192). Implementation requires approval of this spec and its [plan](../plans/2026-12-01-org-security-ceilings.md). The permission settings cleanup [#1190](https://github.com/capybara-hq/core/pull/1190) is merged and forms the implementation baseline.

## Evidence on current main

Checked core at `d1562ebd0` and plugins at `f92dbb755` against the November 30 review. The core review's extension switch path moved from `catalog` to `tools`.

| Review finding | Current behavior |
| --- | --- |
| `tool-policy-not-a-ceiling` | `packages/kernel/src/tools/policy.ts:210–235` applies `forbiddenTools` only to unattended runs and uses `sandboxToolPolicy` to raise four builtin defaults. `orgs/settings.service.ts:290,357` limits that setting to `allow\|ask`. `tools/org-tool-switches.ts:52–58` covers extension tools only. `tools/pipeline.ts:2725–2767` lets Full access and the review model decide an otherwise eligible org ask. `sandbox/permission-facts.ts:590–621` still resolves Full access without a device and has no org profile allowlist. |
| `device-read-denylist`, ceiling portion | [#1181](https://github.com/capybara-hq/core/pull/1181) changed the default in `packages/device/src/state.ts:105–110` to `paths`. Explicit `machine` still reads `/` subject to the denies in `packages/device/src/exec/read-model.ts:119–136` and `exec/operation-types.ts:475–491`. The SDK reports owner reach in `packages/plugin-sdk/src/device-protocol.ts:640–670`. The kernel's `packages/kernel/src/sandbox/device-sandbox.ts:165–239` intersects network and outside-sandbox authority, and has no project reach layer. |

## Design choice

Use a single relational policy table and the existing tool admission and permission authority paths. A rule attached to an agent misses other agents, child runs and stale tool maps. Connector, extension and sandbox settings in separate stores would leave execution and grant decisions to reconcile their answers. The org policy is a tightening layer above tool declarations, member settings, approvals and profiles.

### Org tool policy

Create `org_tool_policies` with primary key `(org_id, tool_key)`, checked `policy` and `unattended_policy` columns (`allow | ask | deny`), a row revision allocated from a PostgreSQL sequence, and actor/time audit metadata. A missing row or column value of `allow` imposes no additional restriction. A tool-wide rule and a named per-call rule (such as `Platform:<operation>`) combine by maximum restriction. In an unattended run combine both columns the same way, so unattended `allow` cannot lift attended `ask` or `deny`. A person-triggered attended trial retains attended semantics. Use SDK canonical builtin, connector and extension keys. The model's sub-agent dispatch uses the builtin `Agent` key. `SendMessage` and other coordination tools retain their own keys, and every tool called inside a child uses the same live org table plus existing child and parent rules. A person's direct forked skill dispatch keeps its person-initiated semantics. The child's tool calls are covered.

At the start of `createDecidePolicy`, resolve the org restriction for the tool and per-call key. An org deny stops the call. An org ask raises the effective result to at least ask, after preserving any denial or unavailable state from the tool, member policy, agent policy, hooks or required-role checks. Tool annotations and connector templates supply baseline defaults. Tool lifecycle status (missing, disabled, drift review, plugin off) remains a separate availability constraint. `allow` removes the org ceiling on that tool and carries no permission to bypass any lower restriction or secure input.

An org ask requires affirmative, once-only human approval. Carry that requirement through approval
creation and authorization independently of the displayed source or escalation role. Resolve live
restrictions before grants or recorded profile decisions. An org ask skips `profileStep` and never
uses or issues remembered or task grants. Role escalation keeps its qualified human approver.
Unattended `fail` refuses without a grant suggestion, and `wait` requires an eligible human.

Bind approval to the exact input, tool definition hash, authorized human, and the sorted set of
`(tool_key, row_revision)` pairs contributing a fixed ask. Allocate a fresh sequence revision on
insert or a material row change. An unrelated row edit or no-op preserves the binding. A change to
a contributing row or its deletion and recreation invalidates the binding. Recheck before durable
admission, including child dispatch and secure-input resume. Supersede stale attempts through the
existing approval-attempt mechanism. The settings edit precondition is independent of approval
identity.

Use the live policy at final tool admission as well as at initial decision and approval resume. Serialize admission and policy edits at the last existing durable start boundary under the org authority lock, with a consistent lock order. A policy write that commits before admission wins. Restarts may consume already-issued durable starts under the existing unknown-outcome rules. An org tool policy change does not replay completed work or attempt to undo a completed effect. Derive grant eligibility and visibility from the same table. Replace the extension switch editor with the security page and keep the extension's independent install and visibility checks. Reuse the previous switch's review of affected agents when blocking an extension tool, with a confirmation bound to the proposed changes. Hide broadly denied tools from new model tool maps, with the dispatch gate as the authority for loaded, dynamic and stale maps. Preserve recorded tool maps and decisions in replay.

Automation startup, grant issuance, saved grant reuse and in-run decisions use live rows. Store
Git push denials separately in `org_git_push_denials` keyed by org and repository target. The
reserved target `*` means all repositories. Other targets are normalized `owner/repo` using
the current trim and case rules. Check both targets in grant creation, grant reuse and final push
admission through `automations/grant-rules.ts` and `tools/git-push-policy.ts`. Git denials are
unattended-only. The policy table continues to hold ordinary tool and per-call keys.

### Allowed permission profiles

Add a platform `devices.allowedProfiles` ceiling and an optional org `allowedProfiles` override.
Use the network ceiling's config precedence, publication and configured/effective source reporting.
The default platform ceiling is all three profiles. Require `request-approval` in every explicit
subset. An unset org inherits the platform ceiling. Reject a wider org write and intersect existing
org choices with a later platform narrowing. Malformed storage resolves to `request-approval` alone.
Serve the effective subset in the member permission view and filter both selectors. The conversation
create and profile PATCH services validate explicit HTTP and Platform selections under the same
authority ordering as ceiling writes. A disallowed selection returns
`org.permission_profile_not_allowed`. An omitted profile uses the existing default if permitted
and `request-approval` otherwise.

Apply the current effective platform/org list when resolving the effective profile at every approval, crossing and model-context boundary, including no-device conversations and descendants. When a platform or org narrowing removes a selected profile, transactionally reset affected roots to `request-approval`, clear consent, advance the profile revision and log the existing permission transition with the applicable platform or org policy cause. Use the existing transition and outbox path to invalidate pending profile automation and refresh views. An automatic approval from a profile that has since been removed cannot admit unstarted work. An already-started operation does not end merely because its profile changed. Adding the profile back does not restore its selection or consent. Log effective model-visible changes using the permission-context mechanism and the applicable `DriftReason`, with zero drift for logs written by the resulting format.

### Project reach

Set platform `devices.projectReach.ceiling` with standard config precedence and an admin-stored fallback, plus optional org `projectReach` override. The platform's default maximum is `machine`. Device owners keep their independent choices, including the existing `paths` default for a new local connection. The effective order from narrowest to widest is `workspace < paths < machine`. Reject an explicitly wider org write and clamp existing org values after a platform narrowing, the same way network ceilings clamp. An org setting deletion follows the platform and counts as widening if effective reach increases. Expose configured, effective and limiting-source values. No approved path is added by this feature.

Use one provider-neutral enforced reach in the permission facts and device reports for providers that expose host/project reach. Read scope is the intersection of platform, org and owner/provider bounds. An instance-confined provider that exposes no host/project path outside its managed roots can attest `workspace`; a provider that cannot prove compliance is unavailable for restricted reach. Under `paths` the device enforces its owner-approved paths and runtime roots. Under `workspace` it rejects external project selection, browsing, project read and write roots, even when a previous allowed project remains stored. It does not silently substitute another project. Existing mounted-root, denied-path, write and connection-isolation checks still run. Internal preparation and service staging stay limited to their dedicated validated runtime roots. When the platform/org reach ceiling is below `machine`, `effectiveDeviceSandbox` closes
outside-sandbox execution and reports the limiting outside layer as platform or org, with reason
`reach`. The stricter configured layer wins and platform wins a tie. Preserve any independently
stricter outside-sandbox result. The outside-layer result governs background execution and any
loopback access that depends on outside execution. The owner's independent read preference still
leaves their outside permission governed by the existing outside rules.

Add the reach-enforcement feature to the existing authenticated dial-in hello feature list.
Unknown features are ignored by older peers. Send the additional generation-bound reach authority
only when negotiated end to end. On bind and before affected work, compare the effective
platform/org ceiling with the owner's reported reach. If the cap is narrower and the device lacks
enforcement capability, report the device unavailable with “Upgrade the device program.” A
device already confined to the cap or narrower continues under its owner boundary, including a
device without the new feature. With the default ceiling `machine`, absence of the feature alone
does not affect availability. Cloud providers can attest their existing managed-root boundary.

For a negotiated device, `device-local` forwards the authority for execution, background start,
native reads and writes, prep, scan/browse, and services. The device validates the authenticated
generation and intersects the cap with its live local owner ceiling. Require proof of application
before admitting further work that needs additional confinement. The provider uses
`matchesProjectReachAck` to check the echoed cap and generation. A missing or mismatched
acknowledgment fails the operation and fences that generation before its next admission. Reconnects
or owner policy changes trigger eligibility checks and do not clear a proof failure for the same
generation. On narrowing, publish through the existing authority locks, epochs and
outbox, reject stale admissions, and wait for acknowledged revocation or proven generation
replacement before granting further work if existing work exceeds the new cap. Widening affects
new admissions and resets Full access consent if approved authority would grow. Capture effective
model-visible facts through the existing permission context.

### HTTP, Platform and web

Provide one org security page at `/settings/security` with sections for tool rules, permission profiles, and device ceilings (project reach, with links to the existing device/network settings). Show canonical tool keys and tool source, including per-call keys, saved unavailable keys and unattended policy. Edit Git push denials as a separate repository-target field in the same page. Display the difference between human approval and deny using localized copy. The page uses the design FormPage and table components, thin server page/client view and query cache, with save errors and stale-revision recovery. Remove the former org policy editors from org automation settings, connector admin and extension settings. Leave non-policy settings, and member connector preferences, where they are.

Use `GET` and `PATCH /api/v1/orgs/:orgId/settings/security` for admin view/write (`org.update`), with bounded cursor pagination on the tool catalog and write patches keyed by canonical tool key and separate Git repository targets. One patch applies all selected updates transactionally with expected security revision, validation, audit and existing org write authorization rechecked under lock. Supply `org-security.get` and `org-security.update` operations using the same DTO schemas and services. Token and Platform writes may only narrow effective policy, profile membership and reach. Widening requires the interactive admin web flow. Add the platform profile and project reach controls to the existing super admin settings route and operation, again with narrowing-only token/Platform behavior. Use the existing member org settings and permission-profile routes for effective member state, with matching route/Platform schema updates. A widening refusal names the web destination and yields a handoff link where the operation sends the user to the web. Cover every new route and update existing operation descriptions or remove retired operation mirrors. Use English model and audit text and en/zh i18n, including 超级管理员 for the super admin.

## SQL conversion and rolling releases

Run one kernel SQL migration for the old settings. Take the next free number at merge. Add both tables, their org foreign keys, checks, indexes and dark org-scope policies in that file. Copy policy from the old settings into the new tables and retain the old keys and switch table for old replicas. Keep other org JSON fields intact. Use ranked merge in the migration and canonicalize Git keys with the same trim/case behavior as the current crossing check. Existing keys that are syntactically acceptable in the old list but currently absent from the tool catalog retain exact-match blockers, including per-call keys. This keeps a restored tool blocked. Fixtures test every shape below and re-applying the conversion to an already-converted state.

| Stored shape | Result |
| --- | --- |
| `sandboxToolPolicy` missing or `allow` | No org ceiling row for this setting. |
| `sandboxToolPolicy` equals `ask` or any other present JSON value (including null) | Fixed ask for exactly `Bash`, `Write`, `Edit`, and `Deliver`. |
| Absent `automations` or absent `forbiddenTools` in an object | No unattended rule from this setting. |
| `forbiddenTools` array | Set unattended deny for each distinct nonempty tool or per-call key up to the old accepted 200-character bound. Preserve valid entries after bad entries and beyond the old cap of 500 if present. Put recognized Git crossing entries in `org_git_push_denials` with the existing normalization. Preserve any exact ordinary-tool match separately if it existed. Empty lists impose no rule. |
| Present malformed automation group or non-array `forbiddenTools` | Raise a SQL exception listing all affected org IDs in stable order and abort the transaction. The operator corrects the source through the existing administration path before retrying. Do not log settings values. |
| `org_tool_switches.enabled = false` | Attended deny, including dormant extension keys. An enabled switch contributes no restriction. |
| Connector policy source `admin` | Convert `ask` to fixed org ask, `deny` to org deny, `allow` to no extra ceiling. Store the declaration baseline independently of the retired override and use it in the new reader. Preserve the old admin baseline for old replicas until the contract migration. If the original admin allow overrode an annotation ask, this may tighten to an ordinary ask. Preserve any stronger baseline available from the stored spec. |
| Connector policy source `derived` or `template` | Keep its baseline intact. This is declaration/template policy and not an independent org override. |
| No old profile or project ceiling fields | All three profiles available; platform maximum `machine` subject to the current owner reach. Keep current person-consented profiles, owner state and device network/outside settings. |

Ship the expansion SQL, all new policy reads, and the removal of old settings routes and their
Platform mirrors in the same core PR. The expansion transaction locks the source rows and tables
against concurrent policy writes, copies their values and installs PostgreSQL triggers on the old
representation before commit. The triggers reject changes to retired org JSON settings, including
`sandboxToolPolicy`, `forbiddenTools` and the migrated automation policy fields. Compare those
paths so replacing the automation group cannot bypass the fence. Reject writes to
`org_tool_switches` and connector admin policy writes, including changing or clearing an existing
admin override. Leave unrelated settings, declaration and template updates, and connector
lifecycle writes available. The error is `security policy moved; retry after the upgrade`.

Old replicas keep reading and enforcing the copied old rules. The new code reads and writes the
new policy tables, and the security page is editable as soon as it is served by a new replica.
During overlap a widening leaves the old replicas stricter. A narrowing reaches them as the old
cohort drains, as with other rolling setting changes. Keep tool admission, unaffected routes,
queue processing and gateway connections running, and preserve existing BullMQ and outbox inputs.

In the following release, after the old policy readers and writers have drained, the contract
migration drops the triggers, their functions, the retired JSON keys and the switch table. Clear
retired connector overrides after preserving the derived baseline. Verify that an old-shape
write fails after expansion, new-policy writes work throughout overlap and the contract
migration preserves the new tables.

## Verification and spec amendments

Amend the changed sections of [approval-only profiles](2026-11-19-approval-only-profiles-design.md), [platform/org layering](2026-11-07-platform-org-layering-design.md), [connector member policies](2026-11-09-connector-cards-and-member-policies-design.md), [device provider](2026-11-21-device-provider-design.md), and the affected automation, sub-agent, background Bash and Platform parity decisions in the implementation PRs that change those behaviors. Local verification is `pnpm verify --fast` and the changed Vitest files. The plan adds scoped integration, two-replica and device conformance coverage. Official provider verification uses the repository's live-service tests when the configured credentials are available.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- **Sandboxes**, “A profile chooses who approves every approval addressed to the person” changes
  to exclude fixed org asks. Document the effective allowed profile ceiling and project reach
  alongside the outside-sandbox and network bounds.
- **Extensions**, “org admins may switch off single extension tools” changes to describe the org
  tool policy applying to all tool kinds.
- **Platform tool** adds narrowing-only token and Platform writes for org security policy, profile
  ceilings and reach. Widening follows the interactive human route and returns the web handoff.
  Apply these three `AGENTS.md` edits in the implementing PRs.
- Org data access is scoped. A new `org_id` table ships its dark `org_scope` policy.
- Security writes are transactional. Owed work is recorded in the outbox in the writer transaction.
- Keep old queued payloads usable. Applied migrations are immutable. Allocate the migration number at merge.
- Every route has a matching Platform operation, shared input schemas and a parity test.
- New web pages use design templates, query cache and en/zh i18n. Model-facing text is English.
- History is append-only and model-visible permission facts are logged with a `DriftReason`.
- Regenerate SDK reports for public changes and include changesets for each changed published package.
