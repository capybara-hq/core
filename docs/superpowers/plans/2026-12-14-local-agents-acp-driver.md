# Local agents ACP driver: SDK mode policy, kernel and web (core plan)

> **For agentic workers:** Use superpowers:executing-plans or the repository's ai-native-delivery
> skill to implement this plan task by task. Steps use checkbox syntax.

**Goal:** Replace the single-elevated-mode table with a reviewed tier and role table that adds
`copilot`, `qwen` and `kimi`, enforce it at grant creation and admission, and serve it to the web.

**Architecture:** The SDK owns the table and the policy function (shared by kernel and daemon).
The kernel validates grant scopes and admission against it and exposes it read-only. The web
reads it instead of a copy. The plugin side is the plugins plan of the same date.

**Tech Stack:** TypeScript, NestJS, Kysely/Postgres, Next, Vitest.

**Spec:** [Local agents ACP driver design](../specs/2026-12-14-local-agents-acp-driver-design.md),
Part 1. Read the Local agents section of
[owner decisions without signing](../specs/2026-12-13-remove-signing-design.md) first.

## Global constraints

- One task worktree per task (`pnpm wt:new <branch>`); main checkout stays on `main`.
- Write the failing test first, watch it fail, then implement. Run named tests from the repo root:
  `pnpm exec vitest run <paths>`. `pnpm verify --fast` before pushing.
- No compatibility paths for stored modes the new table refuses (pre-0.1.0).
- Maintainer decisions Q1–Q4 (spec, 2026-12-15) are settled: agents may use every mode of a kind,
  bounded only by the owner's grant. Architecture review re-checks that change before T1 merges.
- T4 release waits for the tier check of every non-`full` mode (spec Real-machine checklist item 4,
  existing kinds included; Codex `default` may move from `edits` to `auto`). The plugins plan P8
  records the evidence; correct the SDK table before release.

## Review focus

1. Agent work is admitted only for an exact `agent × mode × root` the owner's live grant lists
   (T2).
2. A grant scope cannot name a pair the table lacks, and an old stored scope cannot admit one
   after the table changes (T2).
5. A grant covers only the tier and native mapping digest it pinned: a higher tier or a changed
   digest fails closed (T1 digest, T2 pins).
6. A pending owner request never extends a deadline or grant (T2).
3. Owner review still triggers exactly for person launches of `full` modes (T1, T2).
4. No agent-initiated path (tool, peer chain, trigger, automation, Platform operation, API token,
   IM reply) can produce `initiator: "person"` and so bypass the grant or the owner review of a
   person `full` launch (T2).

## Tasks and waves

| Wave | Task | Trust boundary | Depends on |
| --- | --- | --- | --- |
| 1 | T1 SDK table and policy | **yes**: review alone on the most capable model | architecture re-check of Q1 |
| 2 | T2 Kernel grant and admission enforcement | **yes**: review alone | T1 |
| 2 | T3 Kernel serves the table; web grant dialog | no | T1 |
| 3 | T4 Release | no | T2, T3 |

### T1. SDK mode table and policy (trust boundary)

Files: `packages/plugin-sdk/src/conversation-target.ts`, `packages/plugin-sdk/src/local-agent-mode.ts`,
`packages/plugin-sdk/src/device-service.ts`, `packages/plugin-sdk/src/index.ts`,
`packages/plugin-sdk/test/conversation-target.test.ts`,
`packages/plugin-sdk/agent-docs/extension-points/conversation-target.md`,
`packages/plugin-sdk/api/plugin-sdk.api.md` (generated), `.changeset/*.md`.

- [ ] Tests first in `conversation-target.test.ts`:
  - table invariants 1–6 of the spec over `localAgentSpecs()` (unique ids, person default of tier
    `read-only`/`ask`, `agentDefault` present iff the kind has a `full` mode and names it, at least
    one mode, every `native` mapping states the mode explicitly and is unique within the kind);
  - `localAgentModeDigest`: stable across key order, differs when any `launchArgs` element,
    `sessionMode` or `settings` value changes; hash the exported canonicalizer’s versioned JSON
    covering kind, mode, tier and native mapping. Changing only the kind, mode or tier also
    changes the digest;
  - `parseServiceAdmission` requires `modeDigest` (64 hex) and rejects a missing or malformed one;
  - a deliberately broken table passed to the exported invariant checker throws (export the
    checker as `assertLocalAgentSpecs(specs)` so the test does not need module tricks);
  - every row of the spec's batch 1 table: `tier`, `elevated`, `mayAsk`, defaults;
  - `localAgentModePolicy("kimi", "person", "yolo").elevated === false` and
    `("kimi", "person", "auto").elevated === true` (tier by behavior, not name);
  - agent initiator: every listed mode of every kind is accepted (same set as people); no mode
    defaults to the `full` mode; a fixture kind without a `full` mode (use the checker with a
    fixture table) throws "Choose a mode for agent work on this local agent" without a mode and
    accepts each listed mode with one; an unlisted mode throws for both initiators;
  - `requiresOwnerReview` only for person + `full`; `requiresGrant` only for agents;
  - mode resolution only goes down: an unlisted mode throws and is never mapped to another; a
    mode id of one kind is never accepted for another kind (for example `yolo` on `copilot`);
    the implicit agent default is the kind's `full` mode only when the grant lists it (kernel
    resolves; asserted in T2);
  - `parseTargetLaunch` accepts the new kinds' person modes and rejects unknown pairs.
- [ ] Implement: types `LocalAgentKind` (add `copilot`, `qwen`, `kimi`), `LocalAgentTier`,
  `LocalAgentModeSpec` (with `native`), `LocalAgentSpec`; the frozen table (Claude and Codex
  `native` copied exactly from their drivers in plugins `daemon/drivers/{claude,codex}.ts`);
  `localAgentSpecs()`; `localAgentModeDigest()` and its canonical JSON helper;
  `ServiceAdmission.modeDigest`;
  `assertLocalAgentSpecs()` run once at module load on the real table; `tier` and `mayAsk` on
  `LocalAgentModePolicy`. Widen `LocalAgentMode` to the union of all ids (add `allow-all`,
  `auto-edit`). Keep `localAgentModePolicy`'s signature and its `TypeError` style.
- [ ] Update `conversation-target.md`: tiers, one mode set for both initiators bounded by the
  grant, "may need your confirmation" below `full`, "a new kind or mode is an
  SDK change with evidence" (spec Part 1, Adding a kind or a mode).
- [ ] `pnpm gen:sdk-api`; changeset bumping `@capybara-hq/plugin-sdk` (minor while in RC: follow
  the repo's pre mode) describing the new kinds and tiers.
- [ ] Run `pnpm exec vitest run packages/plugin-sdk/test/conversation-target.test.ts` and
  `pnpm check:sdk-api`.

### T2. Kernel enforcement at grant creation and admission (trust boundary)

Files: `packages/plugin-sdk/src/conversation-target.ts`, its tests, API report and changeset,
`packages/kernel/src/device-access/local-admissions.ts`, `packages/kernel/src/device-access/host-scope.ts`,
`packages/kernel/src/devices/owner-decisions.dto.ts`,
`packages/kernel/src/devices/delegations.service.ts`, the integration tests next to existing
delegation and external conversation tests (`packages/kernel/test/devices/*`,
`packages/kernel/test/conversations/external/*`; find the current files with
`git grep -l coversLocalAgent packages/kernel/test` and `git grep -l confirmedLaunch packages/kernel/test`).

- [ ] Add and test a shared SDK tier comparator `localAgentTierAtMost(a, b)` in increasing
  order from read-only through ask, edits and auto to full. Regenerate the SDK API report
  and include an SDK changeset. Use this helper for the kernel tier ceiling.
- [ ] Tests first (integration, one app per file, join the existing files where they fit):
  - R2: refuse an agent launch before admission if the daemon version cannot be read.
    Test missing and unreadable versions with a valid grant and assert no dispatch.
  - Fix the constant person initiator in `local-admissions.ts` (around line 368). Derive
    the initiator from trusted kernel context. When the bound scope is agent-initiated,
    use agent policy and carry `agent` into admission. Test default selection and dispatch.
  - L2: assert that delegated admission sends the grant's pinned digest only after checking
    equality with the current digest and the tier ceiling. Refuse a missing or stale pin
    before dispatch. Replace T1's direct current-table digest assignment for delegated work.
  - grant scopes are validated as a full cross product: `agents: ["copilot","qwen"]`,
    `modes: ["allow-all","yolo"]` is refused because `copilot/yolo` and `qwen/allow-all` are
    invalid, and the error names the first invalid pair; `agents: ["qwen"]`,
    `modes: ["default","yolo"]` is accepted; an unknown kind, or `initiators` other than
    `["agent"]` returns `validation_failed`; in every refused case nothing is written;
  - an agent-initiated launch is admitted for `qwen`/`default` when the grant lists exactly that
    pair, and refused for `qwen`/`yolo` under that grant (mode not granted) and for `qwen`/`default`
    under a grant for another root or after expiry;
  - a stored scope naming a pair the table lacks (insert the row directly) admits nothing;
  - pins (R1): creating a grant stores `pins` with tier and digest per granted pair; a request
    body carrying `pins` is refused; with the table's digest for that pair changed (test seam
    over the table), or its tier raised, the old grant no longer covers it and admission fails
    with the "grant again" error; a lower tier also changes the v1 digest and invalidates the
    grant. A stored scope without pins covers nothing;
  - deadline with a pending request (R4): an agent tree in a `mayAsk` mode waits on an owner
    request when the grant expires; the expiry job stops the tree, the request closes as
    `expired`, the deadline was never refreshed by the wait, and no answer is recorded;
  - a person launch of `kimi`/`auto` needs `confirmedLaunch`; `kimi`/`yolo` does not;
  - counterexamples for role derivation (each must end refused or as `initiator: "agent"`
    bound to a live delegation, never as a person admission): a model tool call and a
    `peer_send` chain started by the owner human; a trigger; an automation run and a scheduled
    task owned by the device owner; a Platform operation and an API token of the owner; a reply
    arriving through an IM channel; an extension call. For each, with no grant, and with a grant
    that lists a different mode: refused, no binding row, no person mode row, no daemon dispatch;
    and none of them can satisfy the owner review of a person `full` launch. A request body or daemon reply carrying
    `initiator: "person"` is rejected by the strict parsers;
  - unchanged behavior for claude/codex/agy rows (existing tests stay green).
- [ ] Implement: a `parseLocalAgentScope(scope)` in `host-scope.ts` that checks the strict shape
  (schema unchanged) and runs `localAgentModePolicy(agent, "agent", mode)` for **every** pair in
  `agents × modes`; any `TypeError` refuses the whole scope (no eligibility rule beyond the table);
  call it from
  the owner decision DTO refinement (or the service, where the scope is first normalized) and map
  failures to `validation_failed` with an English message naming the refused pair.
  `coversLocalAgent` additionally calls the policy for the exact required pair and returns false
  on `TypeError`. At creation compute and store `pins` for every granted pair (kernel-side only).
  In `coversLocalAgent` require a pin for the pair, its digest equal to the current
  `localAgentModeDigest`, and the current tier not above the pinned tier; otherwise not covered,
  with the English error "This mode changed since you granted it. Grant it again." Put the pinned
  digest into the admission's `modeDigest`.
- [ ] Run the touched kernel tests and `pnpm test:unit`.

### T3. Serve the table; tier labels in the web

Files: the kernel route `GET /api/v1/orgs/:org/devices/:id/machine-consents` (its controller and
response DTO: `git grep -n "machine-consents" packages/kernel/src`), the `Machine` type and
`machineQuery` in `apps/web/src/lib/query/owner.ts`, `apps/web/src/components/Grant.tsx`,
the target option schema in `packages/kernel/src/conversations/external/external.schemas.ts`
(`TargetModeSchema`), the web views that render local agent modes (find with
`git grep -n -E "confirmedLaunch|launch\.mode|targetKey" apps/web/src`),
`apps/web/messages/{zh,en}.json`, web tests.

- [ ] Tests first: the `machine-consents` response includes `localAgents` equal to
  `localAgentSpecs()` (kernel test); the grant dialog lists every kind and mode, shows tier names,
  marks every mode below `full` "may need your confirmation", adds the vendor-classifier sentence
  for tier `auto` modes, and no longer contains the literal mode table (web test);
  served target mode options carry `tier` from the SDK table (kernel test); the launch and mode
  pickers, the full-access confirmation and local agent activity text show the tier label next
  to every mode id (web tests; for example Kimi `yolo` shows 自动 / Auto, agy `yolo` shows
  完全访问 / Full access).
- [ ] Kernel: add `localAgents` to the `machine-consents` response schema (`createZodDto`), filled from
  `localAgentSpecs()`. Read-only; no Platform operation change beyond the schema (run
  `pnpm check:platform-ops`; the route's operation schema is regenerated from exported schemas).
- [ ] Web: replace the hard-coded `modes` object with the served table; default the selection to
  the kind's `agentDefault` when it has one, else to no mode (the owner must pick); show the
  "may need your confirmation" note for modes below `full`, also where delegated work is
  dispatched (layout follows the existing dialog). For tier `auto` add "The vendor decides which
  actions count as risky; that can change without a tool update." / 「哪些操作算有风险由厂商判断，
  可能不随工具更新就改变。」 Tier labels in zh and en (zh: 只读 / 询问 / 可编辑 / 自动 / 完全访问; never
  企业 or the Latin word agent).
- [ ] Kernel: add `tier` to the served target mode options, computed with
  `localAgentModePolicy(agent, "person", mode).tier`; the web renders it, never derives it.
- [ ] `pnpm check:web-ui`, `pnpm check:i18n`, web tests.

### T4. Release

- [ ] Require P8 real-machine evidence for every non-full tier before release, especially
  Codex default. This is a release gate and does not block T1 merge.
- [ ] Roll out kernel, device and local-agents daemon together. Both mixed versions of
  the strict admission protocol reject requests across the modeDigest change.

- [ ] T1 and T2 each merge after their own review (trust boundary; architecture review may hand
  them to session 8634d152). T1's PR carries `pnpm gen:sdk-api`, passes
  `pnpm check:api-changeset --base origin/main` and has the `@capybara-hq/plugin-sdk` changeset.
- [ ] Catalog format version stays 14. Check whether the `local-agents` permission review rows or
  manifest text list kinds or modes (today the manifest description names Claude Code, Codex and
  Antigravity): if so, the plugin release changes its revision review hash and the super admin
  must review the new revision; say so in the plugin changeset and release notes. Check
  `packages/kernel/bootstrap.json` and `docker/bootstrap-preseed.json`: `local-agents` is not
  listed today; if it ever is, the preseed digest changes and prod and dev upgrades need
  re-approval.
- [ ] Before the cumulative version PR merges, confirm the release order with architecture review
  and the device line (session 0bdd21ca). Then publish the SDK RC before the plugins repo pins it.
  Note in the changeset that plugins naming `copilot`, `qwen` or `kimi` need this SDK and kernel.
