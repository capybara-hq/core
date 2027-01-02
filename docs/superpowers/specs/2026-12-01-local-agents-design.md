# Local agents: a person's Claude Code, Codex and Antigravity as Capybara conversations and peers

Status: draft for maintainer review (2026-12-01, revised 2026-12-02).

> **Superseded in part (2026-12-11).** The host gate (call 1: reach cap and outside-sandbox gate) and the CLI consent (call 3) are replaced by the machine's consent and the gate of §6.2: the machine has not set host services to `never`, and each service's first start asks the owner on the machine. See `2026-12-06-device-model-simplification-design.md` §7.


## Intent

A person runs agents on their own machine (Claude Code, Codex, Antigravity `agy`; later any agent
with a machine-readable interface) with their own accounts. Today they drive each from its own
terminal or through a third-party remote control such as HAPI. This design makes them part of
Capybara in two ways:

1. **HAPI-like use from anywhere.** On the new conversation page the person picks a local agent as
   they pick a Capybara agent, then the device, project, model, effort and mode, and chats with it
   from the web or the mobile app. The session is a conversation in the sidebar like any other.
2. **Peers.** Capybara agents and local agents get the same collaboration tools: list, inspect,
   message and start peers, report to whoever started them, and ask the person. A Capybara agent
   in Slack can hand coding to the person's Claude Code at home; a Claude Code session can hand a
   research task to a Capybara agent and get the report back.

Local agents are not Capybara sub-agents: they are outside programs with their own model, tools,
memory, billing and permission modes. Capybara coordinates them and does not run them under its
rules.

Names: the plugin is `local-agents`; zh UI 本地智能体 (never 平台, which is the deployment layer, and
never the Latin `agent`). A conversation backed by a local agent session is an **external
conversation**.

## Goals

1. The person adds the local agents found on their personal devices (v1: Claude Code, Codex,
   Antigravity), with per-agent defaults: model, effort, permission mode.
2. The new conversation page lists the person's local agents next to Capybara agents; choosing one
   narrows the device to the devices where it is added (fixed when there is one), then offers that
   device's projects or free mode, then the agent's own models, efforts and modes, in the same
   pickers as today.
3. An external conversation lives in the sidebar, search, archive, deletion and `@` mentions like a
   chat conversation; its thread renders in the standard conversation page, live, on web and
   mobile; the composer sends to the local agent.
4. Capybara conversations (when the plugin is enabled) and local agent sessions get the same peer
   tools; reports go to whoever started the work.
5. A Capybara agent passes local agent, device, project, model, effort and mode as tool parameters
   (absent: the person's defaults) and decides by itself whether to ask the person first.
6. Long local work does not hold a Capybara model turn.

## Non-goals

- Other people's machines, accounts or conversations as peers (team collaboration is the
  collaboration plugin's).
- Reviewing what a local agent does inside its session; in `auto` / `yolo` it asks nothing, by the
  person's choice.
- Calling Capybara Platform operations as the person from a local agent.
- Agents as principals (deferred by the collaboration design; peers act as the person).
- Docker / E2B devices and non-macOS hosts in v1.
- Usage and quota display (a later phase).

## Anti-goals

- A dispatching agent approving a local agent's permission request.
- Local agents' credentials (`~/.claude`, `~/.codex`, Antigravity login) read by anything but the
  agent's own binary, or leaving the machine.
- A new, unconditioned way for plugin code to run unsandboxed on people's machines.
- Peers triggering each other without bound.
- Session state held in a kernel replica's memory.

## Decisions (maintainer)

- Only the person's own machine, accounts and conversations.
- Local agents are added one by one; tools and the new conversation page offer only added ones.
- Model, effort, mode, device and project are tool parameters with page-set defaults; a Capybara
  agent may choose any mode, `yolo` included, and may ask the person first.
- Inside a session the local agent's own permission mode governs; Capybara does not review each of
  its commands.
- Sessions an agent starts are visible and can be chatted with directly.
- Unattended runs may start and drive sessions; org admins can forbid it through the unattended
  column of the org tool policy (#1194).
- Approach A below (the choice was delegated to the designer).
- Collaboration MCP injected into local sessions, HAPI style (2026-12-02).
- Capybara agents and local agents are peers with the same tools (2026-12-02).
- The new conversation page is the single entry and is extensible; external conversations live in
  the sidebar like chat conversations (option A, 2026-12-02).
- Deliveries may go into group channel conversations: work dispatched in a group thread reports
  back there, and the Capybara agent's reply is visible to the thread (2026-12-02). A person who
  does not want that dispatches from a web or direct-message conversation.

## Approaches

**A. Host device service driving the person's installed CLIs (chosen).** A plugin device service
runs outside the device sandbox on the person's machine and drives each agent through the
machine-readable interface of the binary the person installed and logged in: `agy acp` (ACP),
`claude` in stream-json mode (permission requests through `--permission-prompt-tool`), `codex
app-server`. Costs: host services in core; one driver per agent.

**B. Bridge built into `capybara-device`.** Smallest trust surface, but core would carry the
drivers and every new agent would need a device release.

Dropped: ACP for all three through the third-party adapters `claude-code-acp` / `codex-acp` (they
embed their own copy of the agent and read the credential files, and put subscription logins
behind a third-party product); driving a local HAPI hub; one-shot `exec` of `claude -p`.

For where sessions live: **external conversations** (chosen) against a plugin-only session list
reached from the new conversation page (two lists, half the symmetry).

For rendering the thread: **mirror into the conversation log and render with the standard thread**
(chosen) against a plugin-rendered thread slot (needs the deferred page override, renders
differently on mobile, makes `@` mentions and search reach into the device).

## Calls made by the designer (check these)

1. **Host service = whole-device escalation.** Admitted only when the platform and org project
   reach caps of [#1194](2026-12-01-org-security-ceilings-design.md) are `machine` and the owner's
   outside-sandbox setting allows outside-sandbox work; the owner's own sandboxed read reach is not
   part of the gate. Narrowing ends host services through #1194's revocation path. Waits for
   #1194; re-aligned if #1194 changes shape.
2. **Only platform-trusted plugins may declare host services**; org-owned plugins are refused at
   import.
3. **On-machine consent from the CLI in v1**: `capybara-device services allow <ext>.<service>`,
   bound to the service files digest; an upgrade that changes the files needs it again;
   `services list | revoke`. A desktop dialog is a later convenience.
4. **Launch checked by consent, not the command review**: fixed plugin code whose digest the owner
   allowed; admission writes the audit action `device.host_service.started`.
5. **Host service lifetime is not the sandbox's**: not ended by idle suspension or
   `maxRunningMinutes`; ends on `capybara-device` exit, plugin disable or uninstall, revocation,
   the gate closing, the device's deletion, the person's removal from the org, their account
   being disabled, or an explicit stop. Each kernel-side change owes the stop in its own
   transaction (`device_host_services.stop_owed_at`) until the machine confirms it, delivered
   again on the machine's next connect and by a periodic sweep while it stays connected.
   `capybara-device` stops every service it runs, host services included, on each terminal end
   of its connection (the machine deleted or revoked: 4003; its credential refused: 401;
   replaced; a new login; `stop` or `drain`; SIGTERM / SIGINT) before it exits; only a network
   loss keeps host services running, and the next connect then reaches one of those ends. So a
   deleted device's owed stops are settled without a confirmation (its machine is closed at
   once, or within a minute after the person's removal, and can never confirm); a disabled
   account's devices are not deleted and their stops stay owed until a machine confirms them.
   "Ends" means the service's process group: the device sends SIGTERM to the group and SIGKILL
   after the grace on every end path, and a lifeline reaper kills the group if the program dies.
   A descendant that leaves the group (`setsid`, a detached spawn, a double fork) escapes these
   kills; that is the consented code's own choice and outside what the device can guarantee.
6. **The external conversation is the session's home.** It is bound, like a chat conversation, to
   the chosen personal device and project, so conversation-scoped device access works unchanged
   for everything done in it. Person-scoped device access remains only for what happens before a
   conversation exists: detecting agents and their options for the new conversation page and the
   local agents page.
7. **The kernel log mirrors the session.** Completed user and assistant messages, tool activity
   summaries, permission requests and their answers, and turn ends are written as `external_*`
   events. Only the title excerpts in §10a may enter an automatic model request. Partial
   text streams over the conversation's live channel without being stored. The device keeps the
   full detail. Replay and evals skip external conversations.
8. **Permission requests go to the person in v1**: an approval card in the thread plus an inbox
   item; the first answer wins and is applied once. A later kernel contract lets the permission
   profile's reviewer decide.
9. **Peers are the person's peer network, not every conversation.** A conversation (chat or
   external) joins the network when it calls a peer tool or is started by `peer_start`; the
   person can also remove one from it. `peers_list`, `peer_read` and `peer_send` see only network
   members, so an unrelated chat conversation is never read or written by a local agent.
   `peer_read` of a chat conversation returns what an `@` mention would (latest compaction summary
   plus up to 12 recent user / assistant turns, at most 16k characters), never tool output.
   Reports go to the starter. Limits on top of the kernel's chain depth
   (`automations.maxEventDepth`, default 8): at most 3 levels of local sessions started by local
   sessions and at most 8 running local sessions per person and org, both platform config,
   enforced by the plugin's tables.
10. **Delivery and reply rights.** Starting a Capybara peer (from a local session or from another
    Capybara conversation) is a directed event through the person's acceptance rule (`auto`
    default, `confirm`, `off`), with subject `{ kind: "peer-start", id: <new peer link id> }`, so
    every start is a new conversation. Everything after the start (`peer_send`, `peer_report`,
    `ask_person` answers) into a chat conversation of the network goes through
    `ctx.conversations.deliver({ orgId, conversationId, text, causeOf })`: it queues a user message
    with a `peerMessage` marker through `ConversationQueue` (a run starts as for an automation event;
    a running run's queue holds it), the marker is model-visible with a new `DriftReason` and the
    zero-drift fixtures run before and after; chain depth and rate guards apply. The kernel refuses
    a delivery into a conversation outside the extension's peer links.
10a. **Titles and model exposure.** Keep the first prompt (up to 80 characters) as a
    placeholder. Preserve manual names and titles supplied by the local tool. For new local
    conversations missing a title, the [title fallback](2026-12-28-local-title-fallback.md)
    permits only short excerpts of the first message and first visible reply for the title
    purpose. Otherwise text reaches a Capybara model only when the person or a peer in the
    network explicitly reads or `@` mentions it, as with any conversation.
10b. **Orgs.** Peer networks, limits, data and permission requests are per org. A personal device is
    registered per org, so the host service, its consent and its sessions are per device
    registration; one machine serving two orgs runs two independent instances.
11. **One conversation, many writers.** The person, the starter and peers may all send into an
    external conversation; messages queue in order; "interrupt" cancels the running turn first.
12. **Tool calls act for the conversation's owner** on the owner's personal device, and are refused
    unless the triggering person is the owner.

## Design

### Part 1: host device services (core)

- SDK: `DeviceServiceSpec.host?: true`; `permissions.deviceAccess.hostServices: string[]`;
  `ctx.deviceAccess` host service methods (`ensureHostService`, `hostRequest`,
  `stopHostService`) taking a scope the kernel issued: in a tool handler
  `DeviceToolScope { call, deviceId }` with the very `ToolCallContext` the kernel passed, valid
  only while the handler runs (a live call mark); before a conversation exists, in a page action
  or query, `DevicePersonScope { person, deviceId }` with the `DevicePersonHandle` the kernel put
  on `UiOrgActionArgs.person` / `UiOrgQueryArgs.person`, revoked when the handler settles (an
  extension never builds a scope from ids); `personalDevices()`; error codes
  `host_not_declared`, `host_gate_closed`, `host_consent_missing`, `not_personal_device`.
  Host services are not declared device services for the conversation-deleted notice: they are
  not instance-bound and never get it (external conversations get their own `deleted` call,
  Part 2).
- Catalog: refuse org-owned plugins declaring `hostServices`.
- Kernel admission: platform-trusted and enabled; personal device of the person; gate (call 1);
  device consent; no command review; audit entry.
- **Device service events** (new): a host service may send events up
  (`{ op: "service.event", name, body }` from the device); the device numbers them (from 1, per
  service) and keeps each until the kernel stored it; the kernel stores each with an outbox job in
  one transaction and delivers it to the extension's registered handler
  (`ctx.deviceAccess.onServiceEvent`) through a queue job with a deterministic id, at least once,
  in order per service (a delivery cursor; a missing seq is waited out one stall window, then
  skipped with a warning). This is how session
  output, permission requests and peer tool calls from local sessions reach the plugin.
- `capybara-device`: unsandboxed launcher with the owner's login environment; consent store and
  CLI; host services survive stream disconnects and suspension.
- `device-local`: forwards host ensure, request, consent and events.

### Part 2: external conversations and the extensible new conversation page (core)

- **Record.** `conversations.kind` gains `external`; `agent_id` becomes nullable for it (a check
  constraint keeps it required for other kinds); new `external jsonb { extension, agentKey,
  label }` and `external_state` (`running | waiting | idle | ended`). `readable()` and the list
  queries admit an external conversation to its owner while the extension is enabled in the org.
  RLS policy unchanged (same `org_id`).
- **Extension contract** `conversation-target@1` (an org-scoped, multi extension point):
  - `targets({ orgId, accountId })`: the local agents to list on the new conversation page, each
    with label, icon, the devices it is added on, and per device its options (models, efforts,
    modes, defaults) and readiness.
  - `start({ conversationId, orgId, accountId, deviceId, project, model, effort, mode, text })`:
    called through an outbox job after the kernel created the conversation and its first message.
  - `send({ conversationId, text, interrupt })`, `answer({ conversationId, requestId, decision })`,
    `stop({ conversationId })`, `deleted({ conversationId })`.
  - `ctx.conversations.appendExternal({ conversationId, events })` for the mirror (call 7) and
    `setExternalState`.
- **First message.** `POST …/conversations/first-message` accepts `target: { extension, agentKey }`
  instead of `agentId`, with `deviceId`, `project`, `model`, `effort` and `mode`; the device must be
  one the target lists; the project binds as today.
- **New conversation page.** The agent row adds the targets after the person's Capybara agents;
  choosing one swaps the model, effort and permission pickers for the target's model, effort and
  mode options and filters the device picker to the target's devices (fixed when one); the project
  picker and free mode are unchanged.
- **Conversation page.** The standard thread renders `external_*` events (messages, activity
  groups, approval cards for permission requests, turn ends); the composer posts to the same
  messages route, which for an external conversation writes the user message and owes `send`.
  The header shows the local agent and device. **Amendment (2027-01-01, #2410).** Owner detail
  and lists display `external_state` by default. The [turn override](2026-12-28-session-liveness.md#current-turn-display)
  handles exact outcomes, pending decisions and confirmed loss of contact independently
  of process observations. Sign-out and deletion leave history readable without device actions.
- **Sidebar, search, archive, `@`.** Lists include `kind = 'external'`; title search as today; `@`
  mentions read the mirrored messages; deletion owes `deleted` (the plugin ends the session and
  deletes the device log) next to today's device notice.

### Offline sends in an existing session (#2410, 2027-01-01)

For an interactive owner's follow-up to the official local target, preserve the original
message, enrollment, authority and order. Before calling the target, an offline device puts
the message on hold. Show one cancellable wait under that input across refreshes and clients.
A pending Stop immediately holds later inputs, even before the first launch advances its
cursor. Record the enrollment at ingress. Show the wait and Cancel with `remainingMs: null`
while online. Start a ten-minute interval at confirmed offline detection. Repeated offline
observations never extend it. Confirmed connectivity clears a live deadline, so a later
disconnect starts a fresh interval. Check the waiting head every 50–70 seconds. Once the
blocking stop exhausts its recovery timer, check about every five minutes. Reconnect still
wakes the head immediately. An early job rearms for the remaining database interval. The
stall sweep takes over if the check is more than five minutes overdue.
Measure withdrawals from the input event throughout.
On recovery recheck all authority and binding rules. Sign-out, replacement, revocation,
archive and deletion close the wait permanently. First starts and unattended calls are unchanged.

Serialize cancellation, expiry and admission on the conversation and message in the existing
device lock order. Recheck database time at the claim. The first valid committed transition
wins. Fence late calls to proven unsent messages and advance only in delivery order. Record
one non-delivery result on expiry and let the person decide whether to resend. Cancelling
one message leaves other turns untouched. After claim, report that delivery started and
leave Stop available. Never replay uncertain dispatches or report them as undelivered.
Recovery on the client only refreshes reads. Keep the device protocol unchanged.

An inconclusive lease lookup preserves the current clock and normal online delivery.
A target that returns before admission can still leave the message waiting on disconnect.
Check for an absent claim or a closed negative receipt under lock before allowing a retry. New inputs join an existing wait at write time.
Ordinary online messages keep the existing retry policy and have no deadline. Reconnect and transport
readiness wake the conversation through the outbox. A separate queue runs staggered checks
and expiration. A closed refusal can return to waiting on confirmed disconnect. Stop targets
the turn preceding waiting inputs. The display-only `external_send_result` event never ends it.

A Stop on a claimed, unfinished local turn freezes the click position and enrollment
in the write transaction, even before the first cursor or activity update. A closed refusal
keeps a waiting input beyond that boundary. An uncertain claim counts as dispatched.
Later messages cannot pass the stop. An online stop alone imposes no deadline. Repeated clicks
keep the boundary. The kernel releases messages on a matching terminal, confirmed death of
the exact bound tree, a service reply to Stop or live service status reporting it is not running.
An accepted claim closed while the tree is stopping without confirmation is insufficient.
A plugin return alone proves nothing. Release does not assert that a turn stopped.

The initial call runs immediately. Reconnect and readiness wake pending stops independently
of waiting messages and UI notifications. The wake queue hands calls to the external
worker, which runs at most two automatic stop recoveries concurrently per replica.
Check at one-minute intervals up to ten times. A new click, reconnect or blocked input can restart recovery. Recheck the
enrollment, authority and absence of later claims under lock before dispatch. Only the owner
sees the pending state. Keep archive cleanup independent of turn delivery.

Apply migration 0328 before deploying workers. Old inserts and existing rows default to
`deadline_active=true`. For an untimed wait the new code ignores `expires_at`. Its finite
compatibility value lets old replicas read, cancel and claim the row using their existing
ten-minute policy. They may still expire it while online. Before inserting a window,
settle messages withdrawn since creation as unavailable. Untimed inserts anchor the legacy
timestamp to the event. Only move it forward under the authority lock after checking
withdrawals, so every later withdrawal remains visible to older workers. Old clients hide Cancel for a
null remaining time. Old erasure workers reject the changed catalog and must yield to
upgraded workers for erasure. Drain old workers, upgrade API replicas and refresh clients before
relying on the new behavior. No change to the device protocol is required.

### Part 3: peers (core + plugin)

- **Tools** (Capybara side, plugin tools; local side, the same names through MCP): `peers_list`,
  `peer_read`, `peer_send`, `peer_start` (local agent or Capybara agent, with the Goal 5
  parameters), `peer_report` (to the starter), `ask_person` (inbox item with push; the answer comes
  back as a message). Keys without dots; English descriptions; a short collaboration etiquette in
  the tool descriptions and the MCP server instructions (message only related peers, never
  broadcast, read before sending, report to the starter, respect the limits).
- **Starting a Capybara peer** (from a local session or a Capybara conversation). `peer_start` with
  a Capybara agent emits a directed event (audience: the person and the agent; subject: a new peer
  link, call 10) through the acceptance rule. Later messages to it use `deliver`; its
  `peer_report` to a local starter reaches the local session through the host service.
- **Capybara → local.** `peer_start` with a local agent creates an external conversation (Part 2)
  with the calling conversation as starter; its `peer_report` comes back through
  `ctx.conversations.deliver` (call 10). A Capybara agent may also park on a watched wait until a
  report arrives.
- **Collaboration MCP.** The host service runs a stdio MCP server per local session, injected
  through `--mcp-config` (Claude), `mcp_servers.capybara` (Codex) and Antigravity's MCP settings,
  with `CAPYBARA_PEER_ID` in the session environment; calls travel as device service events and
  their answers as requests.
- **Overlap.** Sub-agents (`Agent`) stay in-run helpers of one conversation tree; the collaboration
  plugin stays the team tracker; peers are the person's long-lived conversations working together.

### Part 4: the `local-agents` plugin (plugins repo)

- Host device service `agents` (Node): detection of the installed binaries and their login state
  (never reading credential files), one driver per session (call A), per-session event log in its
  state directory, the collaboration MCP, resume through each agent's own resume where supported,
  roll check `busy` while a turn runs.
- Implements `conversation-target@1` and the peer tools; data in `plugin_local_agents` (added
  agents and defaults per device, open permission requests, peer links), every table with `org_id`
  and `account_id`.
- Page `/p/local-agents/`: devices, detected agents, add / remove, defaults, readiness with the
  steps to enable host services.

### Multi-replica

No timers or maps in plugin or kernel memory; device service events and extension calls go through
the outbox and queues with deterministic ids; partial text uses the live channel as a harmless
hint; long connections stay on the gateway role.

## Phasing

1. Part 1 (after #1194's caps and revocation exist).
2. Part 2 kernel and web, with a fake target extension.
3. Part 4 plugin: drivers, target, local agents page.
4. Part 3 peers and the collaboration MCP.
5. Kernel approval contract for extensions (permission profile decides local permission requests);
   quota display; desktop consent dialog.

## Left to the builder

Driver flags and protocol versions (verify against the installed CLIs); the event log format on the
device; the `external_*` event shapes beyond the kinds named; exact tool schemas and limits; layout
details within existing templates (layout changes go to the maintainer with mockups first); how the
login environment is captured.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- **Device services run in the device sandbox**: host services run unsandboxed, only for
  platform-trusted plugins, on the owner's personal device, after on-machine consent, under the
  #1194 `machine` gate.
- **Device access is the conversation's owner on their own personal device**: host services also
  accept a person scope before a conversation exists.
- **Every command passes the command review; a service launch passes it**: a host service launch is
  admitted by gate and consent digest with an audit entry; a local agent's own commands are its
  own permission mode's.
- **Device lifecycle is the kernel's**: suspension covers sandboxed work, not host services.
- **Unattended runs never use device access approvals or grants**: host services rest on the
  on-machine consent, which unattended runs may use; org admins restrict them through the org tool
  policy.
- **The conversation event log is the single source of truth for the model**: external
  conversations have no Capybara chat run. Replay and evals skip their mirrored events.
  The separate title purpose may use the two excerpts defined in §10a.
- **Extensions cannot post into conversations**: `ctx.conversations.deliver` into the extension's
  peer links only, with cause handles (chain depth, rate); its `peerMessage` marker is new
  model-visible input with a `DriftReason`.
- **Only chat conversations can be `@` mentioned** (at-conversation spec §1): external
  conversations can be too, through their mirrored messages.
- **Every conversation has an agent**: an external conversation has a target instead.
- New extension point `conversation-target@1` (agent docs topic, `check:agent-docs`); public SDK API
  changes with `pnpm gen:sdk-api` and a changeset.
