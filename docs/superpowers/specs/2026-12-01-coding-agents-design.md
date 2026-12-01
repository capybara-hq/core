# Coding agents: dispatching work to a person's local Claude Code, Codex and Antigravity

Status: draft for maintainer review (2026-12-01).

## Intent

A person runs coding agents on their own machine (Claude Code, Codex, Antigravity `agy`) with their
own accounts. Today they drive each one from its own terminal, or through a third-party remote
control such as HAPI. This design lets Capybara drive them:

- A plugin page, similar to HAPI's web app, where the person adds the coding agents of their
  machine, starts, renames, archives and chats with sessions, and sees every session live.
- A set of tools so a Capybara agent can start a session on one of those coding agents, send it
  work, wait for it, answer its questions and read its results. "I ask my Capybara agent in Slack,
  it hands the coding to my Claude Code at home" is the target experience.

This is not a sub-agent: the coding agent is an outside program with its own model, tools, memory,
billing and permission modes. Capybara coordinates it; it does not run it under Capybara's rules.

zh UI term: 编程智能体 (never 平台, which means the deployment layer, and never the Latin `agent`).

## Goals

1. A person adds the coding agents found on one of their personal devices (v1: Claude Code, Codex,
   Antigravity), with per-agent defaults: model, reasoning effort, permission mode, working
   directory.
2. Sessions are started, continued, renamed, archived and stopped from the plugin page or by a
   Capybara agent's tools; all of a person's sessions appear in one list with who started them.
3. The person can open any session, including one a Capybara agent started, watch its output
   live and type into it.
4. A Capybara agent sees the added coding agents, picks one and passes model, effort, permission
   mode and directory as tool parameters (absent: the person's defaults). It decides by itself
   whether to ask the person first, through the ordinary Capybara question form.
5. Long work does not hold a model turn: the agent parks on a watched wait until the session
   finishes its turn, asks something, or needs a permission.

## Non-goals

- Other people's machines or accounts, shared machines, or a coding agent serving several people.
- Reviewing what the coding agent does inside its session. In `auto` / `yolo` modes it asks
  nothing, and that is the person's choice; Capybara reviews only the launch of the bridge.
- Replacing Capybara sub-agents, or making a coding agent a Capybara agent.
- Devices other than the person's local machine (`device-local`) in v1: Docker and E2B devices hold
  no coding agent logins.
- Hosts other than macOS in v1 (device services run only on macOS in OS mode today).
- Usage and quota display (a later addition; HAPI shows that it is useful).

## Anti-goals (a failure even if it works)

- A Capybara agent approving the coding agent's permission requests. Questions about the work may be
  answered by whoever dispatched it; permission to act is never decided by the dispatching agent.
- The coding agents' credentials (`~/.claude`, `~/.codex`, Antigravity login) leaving the machine,
  or being read by anything but the coding agent itself.
- A new, unconditioned way for plugin code to run unsandboxed on people's machines.
- Session state that lives in a kernel replica's memory.

## Decisions taken in the conversation (maintainer)

- Only the person's own machine and accounts.
- The person adds coding agents one by one; tools list the added ones first and dispatch only to
  them.
- Model, effort, permission mode and directory are tool parameters with page-set defaults; the
  Capybara agent may choose any mode, `yolo` included, and may ask the person first if it judges so.
- Inside the session the coding agent's own permission mode governs; Capybara does not put each of
  its commands through the command review.
- Sessions a Capybara agent started are listed on the page and can be chatted with directly.
- Unattended runs (automations, scheduled and trigger-driven runs) may start, send to, interrupt
  and stop sessions, in any mode including `yolo`, once the owner allowed the host service on the
  machine. Org admins can forbid this through the unattended column of the org tool policy
  (#1194); there is no extra rule of this plugin's own.
- Approach A (below), with the conditions in "Calls made by the designer" (the maintainer handed
  this choice to the designer).

## Approaches

**A. A host device service driving the person's installed CLIs (chosen).** The plugin ships a
device service that runs on the person's machine outside the device sandbox and drives each coding
agent through the machine-readable interface of the binary the person installed and logged in:
Antigravity through `agy acp` (ACP, native), Claude Code through `claude` in stream-json mode
(`--input-format stream-json --output-format stream-json`, permission requests through
`--permission-prompt-tool`), Codex through `codex app-server`. The service maps all three onto one
internal session model (messages, activity, permission requests, turn ends). Costs: a new class of
device service (host service) in core; three drivers to maintain.

The first draft used ACP for all three, through the third-party adapters `claude-code-acp` and
`codex-acp`. Dropped by the designer after the builder check: those adapters embed their own copy
of the agent (the Claude Agent SDK's CLI, Codex's core in a Rust binary) and read the credential
files themselves, which breaks the credentials anti-goal, does not fit the Node service-files
model, and puts subscription logins behind a third-party product, which vendor terms may not
allow. Driving the person's own binary keeps the login and its terms between the person and the
vendor, as their terminal does.

**B. The bridge built into `capybara-device`.** Only core code would run unsandboxed and plugins
would only talk to it. Smallest trust surface, but core would carry the coding-agent drivers and every new agent would need a device release, against "every capability is an extension". A's
conditions (platform-trusted plugins only, on-machine consent, the #1194 reach gate) buy most of
B's safety.

Rejected without detailed design: driving a local HAPI hub (an extra AGPL daemon with its own
logins and UI); `exec` of `claude -p` (one-shot, no live view, no questions or permissions).

## Calls made by the designer (check these)

1. **Host service = whole-device escalation.** It runs as the person's OS user, unsandboxed. It is
   admitted only when the platform and org project reach caps of
   [org security ceilings (#1194)](2026-12-01-org-security-ceilings-design.md) are both `machine`
   and the owner's outside-sandbox setting on that device allows outside-sandbox work. The owner's
   own sandboxed read reach (`paths` by default) is not part of the gate: it governs sandboxed
   work, and running a coding agent is a separate, on-machine consent (call 3). When a cap or the
   setting narrows, the host service and everything it started are ended through #1194's
   revocation path before further device work is granted. Phase 1 waits for #1194's caps and
   revocation path; no interim gate. If #1194 changes shape in review, this call is re-aligned.
2. **Only platform-trusted plugins may declare a host service**: bootstrap and marketplace plugins
   the super admin imported. An org-uploaded plugin declaring one is refused at import (aligned
   with the design review's `extension-trust-not-tiered`).
3. **On-machine consent, pulled from the CLI in v1.** A plugin's host service starts on a machine
   only after the owner allowed it there with `capybara-device services allow <plugin>.<service>`
   (`capybara-device` usually runs headless under launchd, so it cannot prompt). The readiness page
   shows the exact command. Consent binds plugin name, service name and the digest of the service
   files; an upgrade that changes the files needs it again (the page says so). `capybara-device
   services` lists and revokes. A shell-owned desktop dialog is a later convenience in the clients
   repo, not a v1 dependency.
4. **Person-scoped device access for host services.** Page actions, page queries and inbox buttons
   carry no conversation. For a host service on the acting person's own personal device, the
   kernel accepts a person scope `{ orgId, accountId, deviceId }`. The plugin fills `accountId`
   from the acting person the kernel gives its action, query or inbox handler; it is not
   unforgeable, which matches the in-process full-trust model (approval is governance, not a
   sandbox) and the existing `DeviceAccessScope`. What protects the machine is the platform-trusted
   rule, the reach gate and the on-machine consent. Sandboxed services keep the conversation-bound
   rule.
4a. **The host service launch is checked by consent, not by the command review.** The command
   review judges model-chosen commands inside a conversation; a host service launch is fixed
   plugin code whose digest the owner allowed on the machine, and a page start has no conversation
   or profile to review under. Admission checks the gate and the consent digest instead and writes
   a kernel audit entry (`device.host_service.started`, with person, device, plugin, digest).
4b. **Tool calls act for the conversation's owner on the owner's personal device.** The device is
   chosen from the owner's personal devices with the added coding agent, not the conversation's
   device (a Slack conversation often runs on Docker). As today for device access, the call is
   refused unless the triggering person is the owner, so another member of a group thread cannot
   reach the owner's machine.
4c. **Deletion.** A session belongs to the person, not to its origin conversation: deleting the
   origin conversation removes the origin link and leaves the session running. Deleting a session
   (page action, distinct from archive) ends it and deletes its device log. When the person leaves
   the org or their account is deleted, the plugin ends their sessions, deletes its rows and owes
   the device a delete of their logs (a queue job with a deterministic id, retried until the
   service acknowledges or the device is gone).
5. **Host service lifetime is not the sandbox's.** Idle suspension and `maxRunningMinutes` suspend
   the device's sandboxed work, not host services. A host service ends when `capybara-device` exits,
   the plugin is disabled or uninstalled, consent is revoked, the reach gate closes, or the plugin
   stops it.
6. **Permission requests go to the person in v1.** There is no kernel API today for an extension to
   raise an approval outside a tool call, so the profile's reviewer (review model) cannot decide
   them yet. v1: the request shows on the session page and as an inbox item with Allow / Deny
   buttons (push applies); a parked tool wait returns "waiting for the person's permission" to the
   agent, which cannot answer it. Phase 4 adds a kernel approval contract so the profile decides
   (scheduled, not parked).
7. **The device is the source of truth for transcripts.** The host service keeps an append-only
   event log per session in its state directory; PG keeps the index and the open requests.
8. **One session, many writers.** The person and the dispatching agent may both send into a
   session. Messages are queued per session in order; a message sent while a turn runs waits for
   the turn's end unless sent as "interrupt" (the driver cancels the running turn, then sends).

## Design

### Core changes (kernel, SDK, `capybara-device`, `device-local`)

1. **SDK.** `DeviceServiceSpec.host?: true` and `permissions.deviceAccess.hostServices: string[]`
   (service names). Person-scope variants of `ctx.deviceAccess.ensureService`, `request` and
   `streamTicket` accepting `{ orgId, accountId, deviceId }` for host services only, plus
   `ctx.deviceAccess.personalDevices({ orgId, accountId })` listing the person's personal devices
   with their host-service readiness (connected, reach gate, consent). Public API report and
   changeset.
2. **Catalog.** Import refuses an org-owned plugin whose manifest declares `hostServices`.
3. **Kernel device access.** Admission of a host service checks: plugin platform-trusted and enabled
   in the org; device is the person's personal device; #1194 effective reach is `machine`; owner
   outside-sandbox setting; device reports consent for this service digest (call 4a: no command
   review, an audit entry instead; fails closed when any check cannot be confirmed). Reach
   narrowing revokes host services through #1194's epochs and outbox.
4. **Viewer streams.** A person-scoped viewer ticket whose first message is a person viewer context
   (`{ "kind": "viewer", "accountId": "<id>" }`); held on the gateway role like today's tickets;
   frames never pass through Redis or PG.
5. **`capybara-device`.** A host launcher: no sandbox profile; the owner's login environment (shell
   `PATH`, real `HOME`); code in the read-only service directory, state in the service's state
   directory; network not confined by the device's allowlist (it is the person's own process, like
   their terminal). `capybara-device services allow | list | revoke` (call 3). Host services survive stream disconnects and are not ended by sandbox suspension.
6. **`device-local`.** Forwards host-service ensure, request and stream like other services; reports
   consent and host capability in the device report.

### The plugin (`capybara-hq/plugins`: `coding-agents`)

**Device service `agents` (host, Node).**
- Detects coding agents on the login `PATH` (`claude`, `codex`, `agy`) and their login state; never
  reads or sends their credential files.
- One driver per session, spawning the person's installed binary: `agy acp` (ACP client),
  `claude` in stream-json mode with a permission prompt tool served by the service, `codex
  app-server`. No bundled agent copies and no adapter that reads credential files.
- Per-session append-only event log (messages, tool activity summaries, permission requests and
  answers, turn ends, errors) in its state directory; replays it to viewers and to the plugin from
  an offset.
- Sessions survive viewer and kernel reconnects; on restart of the service, sessions are resumed
  through the agent's own resume (ACP `session/load`, Claude `--resume`, Codex thread resume) where supported, else marked ended.
- Answers the roll check `busy` while any session runs a turn.

**Data (`plugin_coding_agents`, every table with `org_id` and `account_id`).**
- `agents`: the person's added coding agents per device, with defaults (model, effort, mode,
  directory).
- `sessions`: id, device, agent, title, status (`running`, `idle`, `waiting_permission`, `ended`),
  archived, origin (`page` or the starting conversation and tool call), timestamps, last summary.
- `requests`: open permission requests (session, driver request id, options, inbox item id, decided
  by, decision), so a decision survives replicas and restarts and is applied once.

**Tools** (English descriptions, keys without dots):
- `coding_agents_list`: added coding agents, their defaults and availability (device online, gate,
  consent, logged in).
- `coding_session_start`: agent, prompt, optional directory, model, effort, mode, title. Returns
  the session id; the session shows on the page with this conversation as origin.
- `coding_session_send`: text, optional `interrupt`.
- `coding_session_read`: status, open request, output since an offset (bounded; long output through
  the kernel's output archiving).
- `coding_session_wait`: a watched `InputRequired` that settles when the turn ends, a permission
  request opens, the session ends, or the deadline passes; the watcher polls the service.
- `coding_session_stop`.

Questions are not a protocol primitive: a coding agent asks by ending its turn with a question. The
wait returns that turn's last message; the dispatching agent answers with `send`, or asks the person
with its own question tool.

**Pages** (`/p/coding-agents/`, L2 components on design templates):
- Sessions: list of the person's sessions (filter: active / archived, agent, origin), new session,
  rename, archive.
- Session: live transcript through a person-scoped viewer stream, composer (send / interrupt),
  permission requests inline with Allow / Deny, stop.
- Coding agents: devices, detected agents, login state, add / remove, defaults, host-service
  readiness with the steps to enable it (consent on the machine, reach, outside-sandbox setting).
- List refresh through `ctx.ui.invalidate` on the org UI stream; the transcript through the stream.

**Permission requests.** A driver's permission request (ACP `session/request_permission`, Claude's
permission prompt tool, Codex's approval request) → `requests` row → inbox item for the
person (Allow / Deny, linking to the session page; dedupe key per request) and an inline card on
the page. The first decision wins, is applied once to the ACP request, and resolves the inbox item.
The dispatching agent sees only the state.

### Multi-replica

No timers or maps in the plugin process; watched waits use the kernel's watcher; inbox posts and
decisions are idempotent (dedupe keys, `requests` row state); stream connections live on the
gateway role; the session's live state is on the device.

## Phasing

1. Core host services: SDK, catalog refusal, admission gate on #1194's reach facts, consent,
   person scope, lifetime, person viewer tickets (after #1194's reach facts and revocation exist).
2. Plugin service and tools: ACP bridge for the three agents, event log, tools, data.
3. Pages: sessions, live session view, coding agents page, inbox permission requests.
4. Kernel approval contract for extensions, so the permission profile decides coding agent
   permission requests; quota display.

## Left to the builder

The exact flags and protocol versions of each driver (verify against the installed CLIs; the
interfaces named in Approach A are the starting point); the event log format; page layout within the design
templates (layout mockups go through the maintainer first); exact tool schemas and limits; how the
host launcher captures the login environment; resume behaviour per agent.

## AGENTS.md rules touched

- **Device services run in the device sandbox** (writing-device-providers, browser use spec §5): a
  new host service class runs unsandboxed, only for platform-trusted plugins, only on the owner's
  personal device, after on-machine consent, and only under the #1194 `machine` reach gate.
- **Device access is the conversation's owner on their own personal device**: host services also
  accept a person scope (the acting person, their personal device) for page and inbox actions.
- **Unattended runs never use device access approvals or grants**: host services are admitted by
  the on-machine consent, which unattended runs may rely on (maintainer decision 2026-12-01);
  org admins restrict them through the org tool policy's unattended column.
- **Every command passes the command review; a device service launch passes it and fails closed**:
  a host service launch is admitted by the reach gate and the on-machine consent digest instead,
  with an audit entry (call 4a); what a coding agent does inside its own session is governed by its
  own permission mode, not by Capybara.
- **Device lifecycle (suspension, `maxRunningMinutes`) is the kernel's**: it covers sandboxed work;
  host services end on the events listed in call 5.
- **Extensions / catalog**: a manifest declaring `hostServices` is refused for org-owned plugins.
- Public SDK API changes: `pnpm gen:sdk-api` and a changeset.
