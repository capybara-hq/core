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
- Wait for the maintainer's answers to spec Q1 before T1 merges: Q1 changes table rows only.
- T1 also waits for the tier check of every non-`full` mode (spec Real-machine checklist item 4,
  existing kinds included; Codex `default` may move from `edits` to `auto`). The plugins plan P8
  records the evidence; a corrected tier is a table edit in T1.

## Review focus

1. No input reaches admission with an agent initiator on a person-only kind or a person-only
   mode (T1, T2).
2. A grant scope cannot name a kind or mode the table does not open to agents, and an old
   stored scope cannot admit one after the table changes (T2).
3. Owner review still triggers exactly for person launches of `full` modes (T1, T2).
4. No agent-initiated path (tool, peer chain, trigger, automation, Platform operation, API token,
   IM reply) can produce `initiator: "person"` and so reach a person-only kind or mode, or bypass
   the grant (T2).

## Tasks and waves

| Wave | Task | Trust boundary | Depends on |
| --- | --- | --- | --- |
| 1 | T1 SDK table and policy | **yes**: review alone on the most capable model | spec Q1, tier check |
| 2 | T2 Kernel grant and admission enforcement | **yes**: review alone | T1 |
| 2 | T3 Kernel serves the table; web grant dialog | no | T1 |
| 3 | T4 Release | no | T2, T3 |

### T1. SDK mode table and policy (trust boundary)

Files: `packages/plugin-sdk/src/conversation-target.ts`, `packages/plugin-sdk/src/index.ts`,
`packages/plugin-sdk/test/conversation-target.test.ts`,
`packages/plugin-sdk/agent-docs/extension-points/conversation-target.md`,
`packages/plugin-sdk/api/plugin-sdk.api.md` (generated), `.changeset/*.md`.

- [ ] Tests first in `conversation-target.test.ts`:
  - table invariants 1–5 of the spec over `localAgentSpecs()` (unique ids, person default of tier
    `read-only`/`ask`, agent-eligible iff a `full` mode allows `agent`, `agentDefault` present iff
    eligible and is such a mode, no `agent` role on person-only kinds, at least one person mode);
  - a deliberately broken table passed to the exported invariant checker throws (export the
    checker as `assertLocalAgentSpecs(specs)` so the test does not need module tricks);
  - every row of the spec's batch 1 table: `tier`, `elevated`, roles, defaults;
  - `localAgentModePolicy("kimi", "person", "yolo").elevated === false` and
    `("kimi", "person", "auto").elevated === true` (tier by behavior, not name);
  - agent initiator: `copilot`/`qwen`/`kimi` default to their `full` mode; any other mode of
    those kinds throws; claude/codex/agy keep accepting every mode (unless Q1 says otherwise);
  - a hypothetical person-only kind (use the checker with a fixture table) refuses `agent`;
  - `requiresOwnerReview` only for person + `full`; `requiresGrant` only for agents;
  - `parseTargetLaunch` accepts the new kinds' person modes and rejects unknown pairs.
- [ ] Implement: types `LocalAgentKind` (add `copilot`, `qwen`, `kimi`), `LocalAgentTier`,
  `LocalAgentRole`, `LocalAgentModeSpec`, `LocalAgentSpec`; the frozen table; `localAgentSpecs()`;
  `assertLocalAgentSpecs()` run once at module load on the real table; `tier` on
  `LocalAgentModePolicy`. Widen `LocalAgentMode` to the union of all ids (add `allow-all`,
  `auto-edit`). Keep `localAgentModePolicy`'s signature and its `TypeError` style. The agent-only
  error message: `"This local agent is available to its owner only"`.
- [ ] Update `conversation-target.md`: tiers, roles, person-only kinds, "a new kind or mode is an
  SDK change with evidence" (spec Part 1, Adding a kind or a mode).
- [ ] `pnpm gen:sdk-api`; changeset bumping `@capybara-hq/plugin-sdk` (minor while in RC: follow
  the repo's pre mode) describing the new kinds, tiers and roles.
- [ ] Run `pnpm exec vitest run packages/plugin-sdk/test/conversation-target.test.ts` and
  `pnpm check:sdk-api`.

### T2. Kernel enforcement at grant creation and admission (trust boundary)

Files: `packages/kernel/src/device-access/host-scope.ts`,
`packages/kernel/src/devices/owner-decisions.dto.ts`,
`packages/kernel/src/devices/delegations.service.ts`, the integration tests next to existing
delegation and external conversation tests (`packages/kernel/test/devices/*`,
`packages/kernel/test/conversations/external/*`; find the current files with
`git grep -l coversLocalAgent packages/kernel/test` and `git grep -l confirmedLaunch packages/kernel/test`).

- [ ] Tests first (integration, one app per file, join the existing files where they fit):
  - grant scopes are validated as a full cross product: `agents: ["copilot","qwen"]`,
    `modes: ["allow-all","yolo"]` is refused because `copilot/yolo` and `qwen/allow-all` are
    invalid, and the error names the first invalid pair; `agents: ["qwen"]`, `modes: ["yolo"]`
    is accepted; a person-only fixture kind, a person-only mode, or `initiators` other than
    `["agent"]` returns `validation_failed`; in every refused case nothing is written;
  - a valid `copilot`/`allow-all` scope is accepted and an agent-initiated launch on it is
    admitted; the same launch with mode `default` is refused even if the scope lists `default`
    (insert that scope row directly to simulate a stored pre-change scope);
  - an agent-initiated start or turn for a kind whose table row has no `agentDefault` is refused
    before any binding row is written;
  - a person launch of `kimi`/`auto` needs `confirmedLaunch`; `kimi`/`yolo` does not;
  - counterexamples for role derivation (each must end refused or as `initiator: "agent"`
    bound to a live delegation, never as a person admission): a model tool call and a
    `peer_send` chain started by the owner human; a trigger; an automation run and a scheduled
    task owned by the device owner; a Platform operation and an API token of the owner; a reply
    arriving through an IM channel; an extension call. For each, target a person-only kind
    (`qwen`/`default` style fixture) and a full mode without a grant: both refused, no binding
    row, no person mode row, no daemon dispatch. A request body or daemon reply carrying
    `initiator: "person"` is rejected by the strict parsers;
  - unchanged behavior for claude/codex/agy rows (existing tests stay green).
- [ ] Implement: a `parseLocalAgentScope(scope)` in `host-scope.ts` that checks the strict shape
  (schema unchanged) and runs `localAgentModePolicy(agent, "agent", mode)` for **every** pair in
  `agents × modes`; any `TypeError` refuses the whole scope; call it from
  the owner decision DTO refinement (or the service, where the scope is first normalized) and map
  failures to `validation_failed` with an English message naming the refused pair.
  `coversLocalAgent` additionally calls the policy for the exact required pair and returns false
  on `TypeError`.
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
  `localAgentSpecs()` (kernel test); the grant dialog lists only agent-eligible kinds and their
  agent-role modes, shows tier names, and no longer contains the literal mode table (web test);
  served target mode options carry `tier` from the SDK table (kernel test); the launch and mode
  pickers, the full-access confirmation and local agent activity text show the tier label next
  to every mode id (web tests; for example Kimi `yolo` shows 自动 / Auto, agy `yolo` shows
  完全访问 / Full access).
- [ ] Kernel: add `localAgents` to the `machine-consents` response schema (`createZodDto`), filled from
  `localAgentSpecs()`. Read-only; no Platform operation change beyond the schema (run
  `pnpm check:platform-ops`; the route's operation schema is regenerated from exported schemas).
- [ ] Web: replace the hard-coded `modes` object with the served table; default the selection to
  the first eligible kind's `agentDefault`; show the person-only note for kinds that are not
  eligible only if the dialog lists kinds at all (behavior from the spec; layout follows the
  existing dialog). Tier labels in zh and en (zh: 只读 / 询问 / 可编辑 / 自动 / 完全访问; never
  企业 or the Latin word agent).
- [ ] Kernel: add `tier` to the served target mode options, computed with
  `localAgentModePolicy(agent, "person", mode).tier`; the web renders it, never derives it.
- [ ] `pnpm check:web-ui`, `pnpm check:i18n`, web tests.

### T4. Release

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
