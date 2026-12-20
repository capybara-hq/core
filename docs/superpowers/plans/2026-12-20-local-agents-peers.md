# Local agents plan 4: peers

Spec: `docs/superpowers/specs/2026-12-20-local-agents-peers-design.md`. Issue #2408. Supersedes
the unmerged `2026-12-05-peers.md` (branch `feat/peers`, never opened as a PR), which is deleted
after this merges.

**Goal.** Capybara agents and the person's local sessions coordinate as equal peers through six
tools, gated by a per-device switch and capped at the parent's tier.

**Start condition.** #1519 is closed. The plugins ACP driver train (branches `feat/acp-p1` to P9,
Codex session 4f4c1e84) is merged before any plugin task that touches `daemon/`.

**Repos.** Core (`capybara-hq/core`) first, then a core prerelease, then plugins
(`capybara-hq/plugins`, `plugins/local-agents`).

## Constraints for every task

- Test first: each task starts with the failing tests named in it, then the implementation.
- The kernel derives owner, initiator, parent and tier. No task lets a plugin body, a daemon
  request or tool text supply them.
- Every query on a table with `org_id` runs under the org scope. Writes are `@Transactional`;
  stops and deliveries are outbox jobs with deterministic ids. No process-memory state.
- Integration tests by default, one app per file. Dual-replica tests go in the `container` project
  and join its checked-in list in the same change. No fixed sleeps.
- Model-facing text is English. UI copy is zh and en; zh says 智能体.
- SDK surface changes run `pnpm gen:sdk-api` and add a changeset for `@capybara-hq/plugin-sdk`.
- A task marked **[TB]** changes a trust boundary. It gets the high-risk review tier: an
  independent reviewer who is given the code and the spec section, not the author's summary.

## Review focus

1. A Request approval conversation that read hostile content calls `peer_start` with a full-access
   mode: the owner is asked once on the web, IM cannot allow it, and nothing starts before the
   answer. (C4, C5)
2. The switch is off, or turns off mid-run: no agent start or turn is admitted, agent-started trees
   on that device stop, sessions the person started keep running. (C2, C4)
3. A forged service event names another session, another owner or an ended tree: the kernel
   resolves identity from the binding and refuses. (C7)
4. A child of a child: its cap is its own tier, never the grandparent's; a raised start does not
   raise the parent. (C3, C5)
5. A local and a Capybara agent keep starting or messaging each other: the chain stops at a limit
   with one inbox notice. (C3, C6)
6. A group member or shared task invoker triggers the owner's coordinator: refused. (C4)
7. Text that imitates an envelope or a person's approval inside a report: escaped, never parsed.
   (C6, P4)

## Part A: core

### C0. Amend the earlier specs and the rules (docs)

- Apply the spec's "Amendments to earlier specs" as short superseded notes in the three older
  specs and in the 2026-12-01 spec.
- Update the AGENTS.md "Device access" line within the line budget and the matching section of
  `.agents/skills/writing-device-providers/SKILL.md`.
- Checks: `pnpm check:agent-docs`, `pnpm check:agent-docs-budget`.

### C1. SDK: tiers, cap helpers and the admission cap **[TB]**

Files: `packages/plugin-sdk/src/conversation-target.ts`, `local-agent-mode.ts`,
`device-service.ts`, API report, changeset.

- Tests first (unit):
  - tier order and comparison for every pair;
  - profile to tier and tier to profile, both directions of the spec §3 mapping;
  - `capLocalAgentMode(agent, cap, requested?)`: a requested mode above the cap reports
    `above_cap`; no mode picks the owner default within the cap, else the highest within it;
    no mode within the cap reports `none`;
  - `parseServiceAdmission` accepts `capTier` only with `initiator: "agent"` and requires it there.
- Implement the helpers and the `capTier` field. Remove the SDK text that says agent work needs a
  grant listing the pair.
- This changes the admission the daemon parses: bump the device service protocol version with it.
  Kernel, device program and daemon ship together (see Rollout).

### C2. The device switch **[TB]**

Files: a new migration (next free number), `devices/owner-consent.ts`,
`devices/owner-decisions.{dto,controller}.ts`, `devices/withdraw-authority.ts`, the device login
confirmation route, `platform/exclusions.ts`.

- Migration: allow `kind = 'agentCoordination'` in `device_owner_consents`. Expand only. Recompute
  the erasure catalog fingerprint.
- Tests first (integration):
  - off by default on a new enrollment;
  - only the owner in a live human session turns it on; a token, an admin, a Platform operation
    and a stale revision are refused;
  - turning it off owes a stop for each agent-started tree on that device and for none of the
    person-started ones, in the same transaction;
  - machine logout and re-enrollment revoke it; the new enrollment is off;
  - dual replica: an off racing an agent admission admits nothing after the commit.
- Implement the consent kind, the on and off transitions, the login-time option and the
  human-only exclusion with its reason.

### C3. Peer links, effective tier, cap and limits **[TB]**

Files: a new migration (`conversation_peer_links` with RLS enabled and forced), a new
`packages/kernel/src/peers/` module (`peer-links.ts`, `peer-cap.ts`, `peers.module.ts`),
`db/kernel-schema.ts`, the erasure catalog.

- Tests first:
  - unit: the cap for each conversation kind and each `origin`; the automation task exception;
    the local ceiling; `granted_tier` raises one link only;
  - integration: join on first tool call; link creation with depth = parent + 1; depth 3 and 8
    running refuse with actionable errors and one inbox notice per chain; members of another owner
    or org are never listed; removal ends the link.
- Implement the table, the join and removal paths, `effectiveTier`, `callerCap` and the limit
  checks under the owner's lock.

### C4. Admission for agent-initiated local work **[TB]**

Depends on C1, C2, C3. Files: `device-access/local-admissions.ts`, `host-decisions.ts`,
`host-scope.ts` (deleted), `devices/grant-lifecycle.ts`,
`conversations/external/external-conversations.service.ts`, `apps/web/src/components/Grant.tsx`,
web messages.

- Tests first (integration, plus one dual-replica):
  - an agent launch is admitted only with the switch on, the same owner, the triggering person as
    owner, a mode within the cap and a confirmed root;
  - the admission carries `initiator: "agent"` and `capTier`; a body that supplies either is
    refused;
  - a group member's or shared task's trigger is refused;
  - an agent turn enters a person-started tree without replacing the person mode; it is refused
    when the switch is off or the sender is outside the network;
  - the tree's authority fails closed when the consent revision, the link or the parent's
    authority changes;
  - a mode whose table tier rose above the cap is refused at the next admission;
  - an agent cannot change a mode.
- Implement: derive the initiator; the `peer` authority kind in `currentTreeAuthority` and
  `reserveTree`; remove `coversLocalAgent`, the local-agent `serviceScopes` path and the Grant
  toggle with its copy.
- Person turns in an agent-started session (spec §5): test first that the owner's typed message
  is admitted as person-initiated at the session's current mode with the switch off and on, that
  the owner can change the mode, and that no other account can. No separate takeover step.
- Cleanup in the same PR: rename `requireTakeover` to `requireCurrentPersonMode` (behaviour
  unchanged, its tests keep passing) and drop "takeover" from kernel identifiers, error messages
  and web copy in both locales. `git grep -i takeover` over `packages` and `apps` returns nothing
  outside applied migrations and historical specs.
- Run the existing local-agent admission and external conversation suites unchanged first; they
  pin the person path.

### C5. The above-cap ask **[TB]**

Depends on C3, C4. Files: `tools/approvals.service.ts` (a new approval kind), `peers/peer-asks.ts`,
channel card rendering for the deny-only case, inbox and push.

- Tests first:
  - a start above the cap creates one pending request and starts nothing;
  - only the owner's live web or client session allows it; an IM reply, a token and another member
    are refused; IM may deny;
  - the answer binds to the exact caller, device, agent, mode and root and is used once; a changed
    request needs a new answer;
  - allowed: the child starts with `granted_tier`; the parent's cap is unchanged;
  - denied or expired: the caller gets one peer message with the outcome;
  - a second pending request from the same caller is refused;
  - turning the switch off closes the pending request.
- Implement on the existing reply-bound approval machinery. No new clock beyond the pending
  window.

### C6. Delivery, the `peerMessage` block and reads **[TB: model-visible input]**

Depends on C3. Files: `conversations/queue.service.ts`, `runtime/context/build.ts`, the drift
reasons, `conversations/conversation-ref.ts`, `peers/peer-envelope.ts`, web thread rendering.

- Run the zero-drift fixture tests before the change and keep the output.
- Tests first:
  - a delivery into a member chat conversation queues a user message with the structured marker
    and starts a run; idempotent by client message id;
  - refused outside the network, for another owner, past the chain depth and past the rate limit;
  - the rendered block names the sender from the link, states that the content is untrusted, and
    escapes envelope markers in the body;
  - `peer_read`: summary plus up to 12 turns within 16k characters, no tool output, enveloped; an
    external conversation reads through its mirror with the same bounds;
  - zero drift for a conversation without peer messages; a new `DriftReason` for one with them.
- Implement, then run the zero-drift fixtures again.
- Web: the peer bubble and chip from structured data. Mockups go to the maintainer first.

### C7. Peer calls from local sessions **[TB]**

Depends on C3, C4. Files: `device-access/service-events.ts`, `ctx/create-ctx.ts` (`ctx.peers`),
the isolated extension codecs, `packages/plugin-sdk/src/ctx.ts`, API report, changeset.

- Tests first:
  - an event resolves to the running binding of its tree; owner and org come from that row;
  - an event naming an ended tree, a stopped binding, another placement or a conversation that
    does not match the tree is refused and audited;
  - the peer handle works during the handler and is refused after it settles;
  - every `ctx.peers` method refuses a scope the kernel did not issue;
  - the answer returns to the daemon as a request correlated by call id.
- Implement `ctx.peers` (`list`, `read`, `send`, `start`, `report`, `ask`) over C3 to C6 for both
  scopes: the `ToolCallContext` and the peer handle.

### C8. Starting a Capybara child **[TB]**

Depends on C3, C6. Files: the directed event path in `automations/`, `conversations.service.ts`,
`devices/delegations.service.ts`.

- Ruled in review: the derived authority is the profile only and depends on the parent's link.
- Tests first:
  - the start is a directed event through the person's acceptance rule; each start is a new
    conversation with the caller as parent;
  - the child's profile is the mapping of the cap and never above it;
  - the derived authority carries no outside-sandbox access, hosts, directories or services;
  - the parent stopping or dropping a tier returns the child to Request approval and stops work
    that depended on the profile;
  - an agent cannot start a peer of itself.

### C9. Web: the switch, the stop action and copy

Depends on C2, C5, C6. Files under `apps/web/src` and `packages/design` only as needed.

- Mockups come from the interaction design session (Codex 431854e8); this task implements them.
- The switch on the device login confirmation page; the above-cap card; the peer bubble, chip and
  chain card with "stop chain", naming peers as the sidebar does ("Codex @ device name"); zh and
  en messages. No "takeover" wording or state in the UI.
- Tests: `renderRouteWithCache` for each state (off, on, pending stop, blocked by ceiling); the
  exact decision sent; both locales. `pnpm check:web-ui`, `pnpm check:i18n`.

### C10. Release

- Whole-branch review, `pnpm verify --fast`, CI, merge in wave order, then the Version Packages
  PR and an npm prerelease for the plugins part. Prod is not upgraded by this plan.

## Part B: plugins (`plugins/local-agents`)

Daemon files `daemon/{protocol,base,sessions}.ts` belong to the ACP train until it merges. New
code goes into new files (`daemon/peers/*`, `daemon/mcp/*`); each task touches the three shared
files in one small, separate commit, rebased on the merged train.

### P1. Pin the core prerelease

- Bump the SDK through the single-instance override. Fix only what breaks. Depends on C10.

### P2. The six tools for Capybara conversations

Files: `src/peers/tools.ts`, `src/peers/defaults.ts`. No daemon file; may run beside the ACP
train once P1 is in.

- Tests first: each tool calls `ctx.peers` with the call context and nothing else; kernel refusals
  surface as actionable English errors; defaults (agent, device, project, model, effort) come from
  the owner's settings; keys have no dots and fit the key length check.

### P3. The session token and the MCP bridge **[TB]**

After the ACP train. Files: `daemon/peers/token.ts`, `daemon/mcp/bridge.ts`, `daemon/peers/calls.ts`,
the injection points in the drivers.

- Tests first:
  - a token is created per tree in a 0600 file, never in the environment, and deleted on every
    tree end path;
  - the daemon accepts a call only with the live tree's token and stamps the tree and conversation
    ids itself; ids in the call body are ignored;
  - a call during reconnect or with a slow kernel answers within its timeout with a clear error;
  - the person's own MCP servers keep working when ours is added (Claude Code, Codex, one ACP
    tool).
- Implement the stdio server and the per-driver injection.

### P4. Envelope and the `capybara-peer` CLI fallback **[TB]**

After P3. Files: `daemon/peers/envelope.ts`, `daemon/peers/cli.ts`, the session shim.

- Tests first: a peer message reaches a fake CLI wrapped; text the person typed does not; markers
  in a body are escaped; the reply hint names the MCP tool or the CLI per agent; the shim uses the
  same token file and the same call path as the bridge.

### P5. Spawn-time version check with the cap **[TB]**

After the ACP train. Files: `daemon/sessions.ts` (one commit), `daemon/drivers/version.ts`.

- Tests first: an agent launch on an unknown or untested version is refused unless `capTier` is
  `full`; the check reads the exact binary about to run; a person launch only warns; the launch
  digest check still runs.

### P6. Peer call handling in the plugin

Depends on P2, P3. Files: `src/mirror.ts`, `src/peers/calls.ts`.

- Tests first: a local `peer_start` of a Capybara agent and of a local agent; `peer_report` from a
  local child reaching a Capybara starter and a local starter; refusals returned as MCP errors; a
  duplicate event delivery does not start twice.

### P7. The local agents page and docs

- The switch on the page with its text, the reason agents are blocked (switch off, untested
  version), README, changeset.

### P8. Smoke on real CLIs

- Capybara to local start and report; local to Capybara start and report; local to local across
  two devices; `ask_person`; an above-cap ask allowed and denied; the switch turned off mid-run;
  the depth stop. Announce every macOS dialog to the coordinator before triggering it.

## Waves and dependencies

| Wave | Tasks | Notes |
|---|---|---|
| A1 | C0, C1 | C0 is docs. C1 alone on the SDK. |
| A2 | C2, C3 | Parallel; disjoint files. Both [TB]. |
| A3 | C4, C6 | Parallel. C4 needs C1 to C3; C6 needs C3. |
| A4 | C5, C7 | Parallel. Both need C4. |
| A5 | C8, C9 | Parallel. C8 needs C3, C6. C9 needs C2, C5, C6 and the mockups. |
| A6 | C10 | Review, merge, prerelease. |
| B1 | P1, then P2 | P2 has no daemon file. |
| B2 | P3, P5 | After the ACP train merges. Parallel: new files plus one commit each in shared files. |
| B3 | P4, P6 | P4 needs P3; P6 needs P2 and P3. |
| B4 | P7, P8 | Smoke last. |

- One PR per task. Each PR is opened as a draft and marked ready when it stops changing.
- Each PR merges on a green run against current `main`.
- At most two fix rounds per review; a third goes to the coordinator.

## Rollout of the protocol bump (C1)

The `capTier` field changes the admission the device forwards and the daemon parses. An old peer
on either side rejects or misreads agent work, so the three parts move together and no dual parser
is added (pre-0.1.0).

1. Core: merge C1 to C8 and publish the prerelease (kernel, SDK and the `capybara-device` program
   with the bumped protocol version and exact-version hello).
2. Plugins: P1 pins that prerelease; P3 to P6 ship the daemon that parses the new admission. The
   plugin release is imported into the deployment before the device program is released.
3. Device last: release `capybara-device`. Devices stay offline for agent and person local work
   from the kernel upgrade until they are reinstalled, as in the 2026-12-15 rollout.
4. Gate new local dispatch on matching protocol versions. Drain running local trees under the old
   version before the kernel upgrade; never replay a start.

## Not in this plan

- The kernel approval contract that lets a permission profile's reviewer decide a local
  permission request (2026-12-01 phase 5).
- Usage and quota hints on the new conversation page.
- A per-version owner confirmation that reopens agent work on an untested version.
