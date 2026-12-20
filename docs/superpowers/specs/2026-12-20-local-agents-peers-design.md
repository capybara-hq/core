# Local agents plan 4: peers

Status: approved by the coordinator (2026-12-20), issue #2408. Implementation waits until #1519 closes.

Builds on [local agents](2026-12-01-local-agents-design.md) Part 3. The earlier unmerged plan
`2026-12-05-peers.md` on branch `feat/peers` is superseded by this design and its plan; the branch
is deleted after this merges. Changes the local-agent rules of
[remove signing](2026-12-13-remove-signing-design.md),
[the ACP driver](2026-12-14-local-agents-acp-driver-design.md) and
[grants without duration](2026-12-15-device-grants-without-duration-design.md); the exact
amendments are in [Amendments](#amendments-to-earlier-specs). Baseline `origin/main@f1ff8852e`.

## Intent

All agents are equal peers and any of them can coordinate. A person opens a conversation with a
local agent (Claude Code, Codex, an ACP tool) or with a Capybara agent. Either kind can list, read,
message and start the person's other conversations, report to whoever started it, and ask the
person. Capybara agents call the six tools directly. A local session gets the same six through an
injected `capybara` stdio MCP server, with a `capybara-peer` CLI as fallback.

Trust model (maintainer ruling): the server is trusted. The design defends against a
prompt-injected agent, a compromised device and a compromised account. Authorization is "logged in,
or a setting turned on", never a grant per call.

## Rulings (2026-12-20)

Maintainer:

1. One switch per device: "let my agents coordinate local agents on this device". Off by default.
   Turned on at device login or on the local agents page. Turning it off stops the sessions agents
   started on that device.
2. A child's tier never exceeds its parent's. A request above the cap asks the person once on a
   human route (web or client). It is not refused outright.
3. Cross-device starts are allowed. The gate is the target device's switch plus the cap.
4. IM, group-thread and unattended chains may start local sessions only when the triggering person
   is the owner, capped at tier `edits`. An automation task holding a confirmed Full access grant
   uses its grant instead.

Coordinator:

5. An unknown or untested tool version counts as tier `full`. Only a full-tier parent may start
   it. A person may still launch it, with a warning.
6. An `ask_person` answer is content. The next turn stays agent-initiated.
7. A local parent starting a Capybara child gives the child the profile mapped back from the
   parent's tier.

Kept from 2026-12-07: the system writes the peer envelope, never the sending agent; the CLI
fallback ships with the host service and uses a token file; a peer message renders as a chip built
from structured data.

## What exists today

- No peer code exists in core or in the plugin. Drivers inject no MCP server
  (`daemon/drivers/agy.ts:208`, `claude.ts:404` in the plugins repo).
- The agent path is closed. `device-access/local-admissions.ts:308` rejects every tool call and
  line 368 hard-codes `initiator = "person"`. The agent branches have no caller.
- A delegation can only sit on a root chat conversation (`devices/live-delegation.ts:64-66`), so a
  local coordinator can never hold one. The Grant dialog toggle writes one agent, one mode and one
  root into `serviceScopes` (`apps/web/src/components/Grant.tsx:272-279`).
- Service events identify a device, an extension and a service, not a session
  (`device-access/service-events.ts:61-66`).
- Grant pins, the strict cross product and the untested-version refusal of the ACP spec were never
  built. Only the launch digest exists (`daemon/sessions.ts:405`).

## Threats and honest limits

| Threat | Answer in this design |
|---|---|
| A prompt-injected Capybara agent starts a local full-access session | The device switch (off by default) and the tier cap. A Request approval conversation can start at most tier `ask`. |
| A low-tier session climbs through a child | Child tier ≤ parent tier at every admission, computed from the current mode table. |
| Hostile text in reports, reads and mirrored events | The kernel envelopes every peer text as untrusted. Nothing in it is parsed as a decision. |
| A peer or its text answers a permission request | Unchanged: only the owner answers, on a human route; IM may only deny. |
| Another person steers the owner's coordinator | Refused unless the triggering person is the owner. |
| A stolen IM account | IM-rooted chains are capped at `edits` and cannot answer the above-cap ask. |
| Loops and fan-out | Depth 3, 8 running sessions, the kernel chain depth, a per-link rate limit and one-click subtree stop. |

Limits to state plainly in the product and in review:

- **Inside a full-tier session nothing is prevented.** A prompt injection there has the owner's
  local power. The switch, the cap, envelopes, audit and subtree stop limit how it gets there and
  how far it spreads.
- **The per-tree token confines only sessions below tier `full`.** Sessions run under the owner's
  OS user. A full-tier session can read a sibling's token file or reach the daemon socket, and a
  compromised device can forge any peer call from that device. The token is therefore not the
  boundary between devices. The boundary is the target device's switch and the cap.
- **A compromised device with a full-tier session reaches whatever a full-tier parent may start:**
  full-tier sessions on the owner's other devices whose switch is on, and Full access Capybara
  children. This follows from ruling 3. The switch text says so.
- **Tier `auto` depends on the vendor's classifier**, which can change without a tool update.

## Design

### 1. The peer network (kernel)

A kernel table `conversation_peer_links` records lineage. The kernel owns it because lineage
decides authority; the plugin never supplies a parent, a tier or an account.

| Column | Meaning |
|---|---|
| `org_id`, `account_id` | Scope. Every link is inside one org and one owner. RLS policy in the same migration. |
| `conversation_id` | The member conversation (chat or external). Unique per org. |
| `parent_conversation_id` | The starter, or null for a conversation that joined by calling a peer tool. |
| `root_conversation_id`, `depth` | The chain's root and the member's distance from it. |
| `origin` | How the root's chain began: `web`, `im`, `group`, `unattended`. Set by the kernel at the root and inherited. |
| `granted_tier` | Set only when the owner answered an above-cap ask for this start. |
| `status` | `active`, `stopping`, `ended`, `removed`. |

- A conversation joins when it calls a peer tool or when `peer_start` creates it. The person can
  remove one. `peers_list`, `peer_read` and `peer_send` see only members with the same owner, so an
  unrelated conversation is never read or written.
- Peers are only the owner's own conversations. A call whose triggering person is not the
  conversation's owner is refused (a group member, a shared task invoker).
- Removal, archive, deletion and retention purge end the link and stop its subtree (§8).

### 2. The device switch

A new owner consent kind `agentCoordination` in `device_owner_consents`, keyed like the others by
org, device, owner, machine and epoch, with a revision.

- **Off by default.** Without it every agent-initiated start or turn on that device is refused with
  an error that names the switch and where to turn it on.
- **Turned on** by the owner in a live human session: on the device login confirmation page, or on
  the local agents page. Both use the existing owner decision route (session only, expected
  revision, current enrollment). No token, agent, admin role or Platform operation can write it.
- **The confirmation text** says: agents in any of your conversations can start and message local
  agents on this device; a local agent has no sandbox; sessions on your other devices can reach
  this one.
- **Turned off** by the owner anywhere, including on the device (`capybara-device`). The withdrawal
  revokes the consent and, in the same transaction, owes a stop for every tree on that device that
  an agent started and closes pending above-cap asks for it. Sessions the person started keep
  running, and stop taking peer turns.
- **Lost with the enrollment.** Machine logout, unlink, re-enrollment, owner change and membership
  loss revoke it like the other consents. A new enrollment starts off.
- It needs the existing `hostServices` consent and the service's file consent. It replaces neither.

### 3. Tiers and the cap

Tiers are the ACP spec's ordered set: `read-only < ask < edits < auto < full`.

**Effective tier of a conversation:**

| Conversation | Effective tier |
|---|---|
| External (local) | The tier of its current mode in the SDK table. |
| Capybara, Request approval | `ask` |
| Capybara, Approve for me | `auto` |
| Capybara, Full access | `full` |
| Automation run | The mapping of the task's own confirmed grant; without one, `edits`. |

**Cap of a caller** = the lowest of:

- the caller's effective tier, or its link's `granted_tier` when the owner raised this start;
- `edits` when the chain's `origin` is `im`, `group` or `unattended`, except an automation run whose
  task holds a confirmed Full access grant, which uses that grant's tier;
- the target device's local ceiling.

**Starting a local child.** The requested mode's tier must be ≤ the cap. With no mode given the
child gets the owner's default mode for that agent when its tier is ≤ the cap, otherwise the
highest listed mode within the cap. The root must be a confirmed project of the target device or
its free workspace (`local-admissions.ts:331-343`, unchanged).

**Starting a Capybara child.** The child's profile is at most the profile mapped back from the
cap: `read-only`, `ask` and `edits` give Request approval, `auto` gives Approve for me, `full`
gives Full access. The start still goes through the person's acceptance rule (2026-12-01 call 10).
The child's profile authority is a derived row that depends on the parent's link. It carries no
outside-sandbox access, private hosts, directories or host services; each of those still needs the
owner's own confirmation in the child.

**Untested versions.** The admission carries the cap to the daemon. At spawn, when the installed
version is unknown or newer than the tested range, the daemon treats the launch as tier `full` and
refuses it unless the cap is `full`. A person launch only warns, as today.

The cap is computed at every admission from the current table. A mode whose tier rises is caught
without stored pins. A child can never be used to climb: its own cap is its own effective tier.

### 4. Above the cap: ask once

A start above the cap creates one pending request to the owner instead of a refusal.

- It is an approval card in the calling conversation plus an inbox item with push. It shows the
  caller, the agent, mode and tier, the device, the root, and that everything the child starts may
  use the same tier.
- Only the owner answers, in a live human session on the web or the client. IM cannot allow it.
  The answer binds to this request, caller, target device, agent, mode and root, and is used once.
- Allowed: the kernel starts the child and records `granted_tier` on its link. The parent's own
  tier and later starts are unchanged.
- Denied or expired: the tool returns a refusal the agent can act on.
- The tool call does not hold a model turn. It returns "waiting for the person"; the outcome
  arrives as a peer message.
- At most one pending request per caller. A second one is refused until the first settles.

### 5. Admission of agent-initiated local work

The kernel derives the initiator from the invocation it built. No caller, plugin body, daemon
request or stored row supplies it (unchanged). `local-admissions.ts` changes as follows.

- Line 368 becomes a derived value. Line 308 opens only for a kernel-issued peer invocation.
- A new authority kind `peer` joins `person-mode` in `currentTreeAuthority`. A tree an agent
  started depends on: the target device's `agentCoordination` consent at its revision, the child's
  link, the parent's authority at start time, and the two service consents.
- Checks for an agent launch: same owner and org; the triggering person is the owner; the switch is
  on for the target device's current enrollment; the cap; the root; depth and running limits (§9);
  the placement and consent checks that exist today.
- **Turns.** `peer_send` and `peer_report` into a local session are agent turns. They are admitted
  into an agent-started tree and into a person-started tree, without replacing the person's mode,
  when the switch is on, both conversations are members with the same owner, and the sender's cap
  is ≥ the target's tier. A report from a child to its starter is always admitted on that link
  (the text is enveloped). A send from a lower-tier sender to a higher-tier target is an above-cap
  request (§4), asked once per link.
- Every turn is rechecked at ingress and before delivery, as today. A refused turn never reaches
  the driver.
- An agent cannot change a session's mode. Only the owner can (`daemon/sessions.ts:535`).
- **The person in an agent-started session.** When the person types into a session an agent
  started, the turn is person-initiated and is admitted without a separate takeover step. It uses
  the session's current mode, which the person may change as usual. A person turn never needs the
  device switch.
- The internal guard `requireTakeover` (`host-decisions.ts:22`) stays as a check: the person's
  latest mode row is at the expected revision, not revoked and not superseded. It is renamed to
  what it checks, and "takeover" leaves kernel names, errors and copy.
- Removed: `coversLocalAgent`, the `initiators` tuple, local-agent `serviceScopes` and the Grant
  dialog toggle. The delegation `covers` logic for other scope kinds stays.

### 6. The session credential

Sessions get no kernel HTTP credential. The daemon is already the authenticated transport.

- **Issuance.** At launch the daemon creates a random token for the tree and writes it to a file in
  the session's state directory (mode 0600). The MCP server and the `capybara-peer` shim read it.
  No `CAPYBARA_*` secret is placed in the session environment.
- **Path.** MCP server or CLI → the daemon's socket → a service event carrying the tree id, the
  conversation id, the tool and its arguments → the kernel.
- **Identity.** The kernel resolves the event to the running binding (device, placement, tree,
  conversation, current authority) and takes the org and owner from that row, never from the body.
  The call acts as the owner's account with initiator `agent` and the conversation as the caller.
  The kernel hands the plugin a peer handle that is live only while the handler runs.
- **Scope.** The six peer operations inside the owner's peer network. No Platform operations and no
  other kernel API.
- **Revocation.** The daemon deletes the token when the tree ends. The kernel refuses any event
  whose binding is not running under current authority. A relaunch is a new tree and a new token.
- **Limit.** See [Threats and honest limits](#threats-and-honest-limits): this confines only
  sessions below tier `full`.

### 7. Tools, envelopes and reads

The `local-agents` plugin registers the six tools for Capybara conversations and serves the same
six to local sessions. Every one calls a kernel API (`ctx.peers`) with a kernel-issued scope: the
`ToolCallContext` on the Capybara side, the peer handle on the local side. The kernel does all
authorization; the plugin holds agent defaults and talks to the daemon.

| Tool | Effect |
|---|---|
| `peers_list` | Members of the network with agent, device, state, tier and relation to the caller. |
| `peer_read` | A chat conversation: the `@` mention excerpt (summary plus up to 12 turns, 16k characters, no tool output). An external conversation: its mirrored messages, same bounds. |
| `peer_send` | Queues a message to a member. Refused outside the network. |
| `peer_start` | Starts a local or Capybara child (§3, §4). Parameters: agent, device, project, model, effort, mode, text. |
| `peer_report` | Sends a report to the starter. Refused when there is none or it is gone. |
| `ask_person` | An inbox item with push. The answer returns as a message and is content only (ruling 6). |

- **Envelope.** The sender writes only the body. The kernel adds who sent it, that it is not from
  the person, that its content is untrusted, and how to reply. The sender is the calling
  conversation, never read from text. Envelope markers inside a body are escaped.
  - Into a Capybara conversation: a `peerMessage` block, new model-visible input with its own
    `DriftReason`; the zero-drift fixtures run before and after.
  - Into a local session: the daemon wraps the text before the driver sees it. Text the person
    types is never wrapped.
- `peer_read` output is enveloped the same way. Mirrored external events are device-authored and
  stay out of model input except through `peer_read` and `@` mentions.
- Tool keys carry no dots. Descriptions and errors are English and say what to do next. They carry
  a short etiquette: read before sending, message only related peers, report to the starter.

### 8. Lifetime and stops

Every withdrawal is transactional and owes its stops through the outbox, as in D1.

| Event | Effect |
|---|---|
| The switch turns off | Stop agent-started trees on that device; refuse peer turns there; close pending asks. |
| A parent stops, is archived, deleted or removed from the network | Stop its subtree. A Capybara child returns to Request approval. |
| A parent's tier drops (mode change, leaving auto) | Stop descendants whose tier is now above it. |
| The owner presses "stop chain" | Stop the whole subtree from that member. |
| Enrollment loss, ceiling reduction, org or provider disabled | Existing effects; links on that device end. |
| Disconnect | Running work continues; no new starts or turns; pending stops apply at reconnect. |

### 9. Limits (kernel)

- Depth: a chain is at most 3 links deep from its root.
- Running: at most 8 running agent-started local sessions per owner and org.
- The kernel chain depth (`automations.maxEventDepth`) applies to every delivery and start.
- A per-link message rate limit; past it the send is refused with a retry hint.
- A refusal at a limit creates one inbox notice per chain, never a silent loop.
- Counts are read under the owner's lock in the admission transaction.

### 10. Web and client

Requirements only. The interaction design session (Codex 431854e8) owns the mockups, and new
layouts go to the maintainer first with expanded, medium and compact shown.

- **Local sessions are ordinary conversations** (maintainer ruling, 2026-12-20). They sit in the
  left sidebar grouped by agent like Capybara conversations, labelled by agent and device ("Codex @
  device name"). A session an agent started appears there like one the person started, and the
  person chats with it directly. There is no separate "takeover" concept in the UI.
- The device login confirmation page and the local agents page show the switch with its text.
- The Grant dialog loses the local agents toggle.
- A peer message renders as a peer bubble inside the ordinary thread, in chat and external
  conversations alike. Its chip names the sender the same way the sidebar does (agent icon, agent
  and device or agent name, conversation title), is built from the event's structured data, never
  parsed from text, and opens that conversation.
- The chain card shows the relation (started by, started this, same network), each member as its
  sidebar entry, and a "stop chain" action. A peer that is gone or outside the network shows its
  name only.
- The above-cap request uses the existing approval card.
- zh and en copy; zh says 智能体.

### 11. Multi-replica and audit

- No state in process memory. Links, consents, asks and bindings are rows; stops and deliveries are
  outbox jobs with deterministic ids; counts and caps are read under row locks.
- Every query on the new table runs under the org scope.
- Audit: switch on and off, peer start, send, report, ask, above-cap request and answer, refusals
  at the cap or a limit, subtree stop. Each entry carries the derived initiator, caller, link,
  tiers and cap. No prompt text and no token.

## Amendments to earlier specs

- **Plan 4.** Add a distinct failure code for refusing an agent-initiated start on an unverified version. Keep `version_unverified` as a notice for the person.
- **External turn diagnostics.** Only people with conversation access may expand a diagnostic. Omit it from `peer_read`, mentions, other model inputs, push payloads, notifications and audit details.

- **2026-12-13 remove signing, Local agents, line 141.** "Every agent-initiated start defaults to
  yolo and requires a live grant" becomes: an agent-initiated start needs the target device's
  switch and a mode within the caller's cap; the default is the owner's default within the cap.
  Lines 165-171: an agent turn may enter a person-started tree under §5.
- **2026-12-14 ACP driver.** Grant pins, the strict cross product and grant expiry are dropped
  (lines 238-255 and 572-576). The launch digest stays. "Untested versions and agent work"
  (lines 546-561) becomes §3 above. "Derived sessions" (lines 166-175) is implemented by §3.
- **2026-12-15 grants without duration, lines 19-20.** "No blanket future conversations" keeps
  holding for sandbox scope. Local agent coordination is the one device-wide setting, and it is a
  consent, not a delegation.
- **2026-12-01 local agents.** Call 9's limits move from the plugin's tables to the kernel. Part 3
  is this document.

## Points ruled in review (coordinator, 2026-12-20)

1. **Where the tools live.** In the plugin, over the kernel `ctx.peers` API. All authorization
   stays in the kernel.
2. **Derived profile for a Capybara child (§3).** The profile only, with no outside-sandbox
   access, hosts, directories or services. It depends on the parent's link and drops back to
   Request approval when the link ends.
3. **Messages to a higher-tier peer (§5).** A report to the starter is always admitted, enveloped.
   An upward `peer_send` asks the owner once per link.
4. **`ask_person` answered in IM.** Allowed; the answer is content only.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- **Device access (`ctx.deviceAccess`).** "Only the acting owner on their own device" holds. Adds:
  agent-initiated local work needs the target device's coordination switch and stays within the
  caller's tier; an above-cap request is a reply-bound human approval. Update the line within the
  budget and the detail in `writing-device-providers`.
- **Runtime and replay.** `peerMessage` is new model-visible input with a `DriftReason`; external
  events stay out of model input.
- **Tools.** Six tools with English descriptions, actionable errors and keys without dots.
- **Platform tool.** The switch route is a human-only exclusion; no Platform or token write can
  turn it on.
- **Multi-replica discipline.** Org scope, `@Transactional` writes, outbox-owed stops and
  deliveries, no process-memory state.
- **Migrations.** A new kernel table with `org_id` ships, enables and forces its RLS policy in the
  same migration and joins the erasure catalog.
- **Extensions.** `ctx.peers` and the service-event peer handle are new SDK surface: `pnpm
  gen:sdk-api` and a changeset bumping `@capybara-hq/plugin-sdk`.
- **Web UI.** Design components only; zh and en copy; layout changes go to the maintainer first.
