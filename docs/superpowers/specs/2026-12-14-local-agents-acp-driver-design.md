# Local agents: a generic ACP driver and a reviewed mode policy

Design for #1556 follow-up, 2026-12-14. Extends the [local agents design](2026-12-01-local-agents-design.md)
and the Local agents section of [owner decisions without signing](2026-12-13-remove-signing-design.md),
which stay authoritative for admission, grants, trees and answers. Plans:
[core (SDK, kernel, web)](../plans/2026-12-14-local-agents-acp-driver.md) and
plugins `docs/superpowers/plans/2026-12-14-local-agents-acp-driver.md`.
Research behind every tool fact below: the 2026-12-14 ACP survey (sources listed in
[Sources](#sources)); nothing here was run on a real machine yet.

## Intent

The `local-agents` plugin drives Claude Code (stream-json), Codex (app-server) and
Antigravity (ACP, a dedicated `agy.ts`). Several other coding CLIs now speak the Agent
Client Protocol (ACP) natively over stdio. Instead of one hand-written driver each, the
daemon gets **one generic ACP driver** configured by a reviewed **per-tool descriptor**.

The SDK mode table assumes every tool has exactly one elevated mode and that agent work
defaults to it. That is false for the new tools: some have no native full-access mode,
Kimi's `auto` grants more than its `yolo`, and Copilot's full access is a launch flag
independent of its session mode. The table is the trust boundary shared by kernel and
daemon, so it is redesigned here before any new tool is added.

## Scope

**Batch 1 (this design):**

| Kind | Tool | ACP launch | Driver |
| --- | --- | --- | --- |
| `agy` | Antigravity CLI | `agy acp` | migrated from `agy.ts` to the generic driver |
| `copilot` | GitHub Copilot CLI | `copilot --acp --stdio` | generic |
| `qwen` | Qwen Code | `qwen --acp` | generic |
| `kimi` | Kimi Code CLI (the TypeScript rewrite, `@moonshot-ai/kimi-code`) | `kimi acp` | generic |

Claude Code and Codex keep their dedicated drivers.

**Batch 2 (extension points only, not designed here):** Cursor CLI, OpenCode and
DeepSeek Harness. Each joins only after the real-machine checklist passes on it.
OpenCode and DeepSeek Harness have no native full-access mode. Under the policy below
agents may still use them in the modes the owner granted; every permission prompt goes
to the owner, and their capability card and every delegation say "may need your
confirmation". The driver never simulates full access by auto-selecting allow options.

**Non-goals:** MCP injection (every driver keeps passing no MCP servers, as today),
Windows (the daemon's launch gate is macOS/Linux only), ACP client file system and
terminal capabilities, elicitation forms, Copilot autopilot, any UI layout (an interaction
design pass owns the screens; this document states behavior only).

## Part 1: SDK mode policy (trust boundary)

### Problems with the current table

`localAgentModePolicy` in `packages/plugin-sdk/src/conversation-target.ts` holds
`{ person, elevated, others }` per kind. It derives `elevated` from *the one mode named
elevated*, gives agent-initiated work the elevated mode by default, and allows an agent
any supported mode. Kernel admission, owner review (`requiresOwnerReview`), the daemon
re-check and the web grant dialog (which hard-codes its own copy of the table in
`apps/web/src/components/Grant.tsx`) all depend on it. The kernel stores grant service
scopes as free JSON and only checks membership at admission, so a grant can name a mode
the policy would refuse.

### The new model

Every mode is a reviewed row with an **authority tier**. Tier is assigned from the mode's actual behavior as documented by the vendor
and verified on a real machine, never from its name.

| Tier | Meaning (what the mode lets the tool do without asking) |
| --- | --- |
| `read-only` | Nothing that writes or runs side-effecting commands; planning and reading only |
| `ask` | Reads; asks before edits and commands (the tool's own deny rules apply) |
| `edits` | Edits in the working directory; asks before commands |
| `auto` | Most actions; a classifier, sandbox or sensitivity rule still decides or asks for some |
| `full` | Native "never ask": the tool runs every action without a prompt (explicit deny rules may still refuse) |

Tiers are ordered. `elevated` means tier `full`. Person launches of a `full` mode need
the owner review that exists today (`requiresOwnerReview`); `auto` stays non-elevated
for people, as the signing-removal design already decided for Claude and agy.

**One mode set for both initiators (maintainer decision Q1, 2026-12-15).** An agent acts
for its owner, so the modes an agent may use are exactly the modes the owner can pick for
a new conversation with that tool. The limit on agent work is the owner's grant, not the
table: a delegation names `agents × modes × roots` and an expiry, and agent work may use
only a pair the owner ticked (strict cross product, below). A tool without a native
`full` mode is therefore usable by agents too; when it asks for permission during agent
work, the request goes to the owner like any other (only the owner can allow; agents,
automations and peers can never answer), and the capability card and the grant dialog
say "may need your confirmation" for every mode below `full`. Tier is used for display,
the grant dialog, owner review of person `full` launches and the full-tree prompt signal;
it does not decide who may select a mode.

**How the role is derived.** The kernel sets the initiator; no caller, plugin body,
daemon request or stored row supplies it. It is `person` only on the direct human
external-conversation routes (start, send, owner set-mode and web answer in
`external-conversations.service.ts`), which run behind the interactive human guard as
the conversation's owner on their own device. Every other path is `agent`, even when a
human started the chain upstream: model tool calls (including `peer_send` and other
peer tools), sub-agents, triggers, automations and scheduled tasks, Platform operations
and API tokens, extension calls, and messages or replies arriving through an IM channel.
Agent work is admitted only through a live delegation binding whose required scope says
`initiator: "agent"` (`local-admissions.ts`); a person mode row can never admit it. IM
may only deny a pending request, never allow or start. A path that cannot be classified
is refused, never treated as `person`.

```ts
export type LocalAgentKind = "claude" | "codex" | "agy" | "copilot" | "qwen" | "kimi";
export type LocalAgentTier = "read-only" | "ask" | "edits" | "auto" | "full";
export interface LocalAgentModeSpec {
  id: string;                      // Capybara mode id, unique within the kind
  tier: LocalAgentTier;
  native: {                        // how the daemon applies the mode (reviewed, normative)
    launchArgs: readonly string[]; // process-level flags, in order
    sessionMode?: string;          // native session mode id set after every open
    settings?: Readonly<Record<string, string>>; // other per-session settings (Codex)
  };
}
export interface LocalAgentSpec {
  kind: LocalAgentKind;
  personDefault: string;           // a mode of tier read-only or ask
  agentDefault?: string;           // the kind's full mode, present iff it has one
  modes: readonly LocalAgentModeSpec[];
}
```

Invariants, checked by an SDK test over the whole table and asserted once when the
module loads (a table that breaks them throws on import):

1. Mode ids are unique per kind and match the existing mode id pattern.
2. `personDefault` exists and has tier `read-only` or `ask`.
3. `agentDefault` is present iff the kind has a mode of tier `full`, and names it.
4. Every kind has at least one mode.
5. Every mode's `native` mapping states the mode explicitly: a mode flag in
   `launchArgs`, a `sessionMode`, or `settings` (M2: no tool default is ever relied on).
6. Within a kind, modes have distinct native mappings after canonical JSON serialization.

`localAgentModePolicy(agent, initiator, mode?)` keeps its signature and result fields
and adds `tier` and `mayAsk`:

- Unknown kind or initiator: `TypeError` (unchanged).
- No `mode`: `personDefault` for people; for agents `agentDefault`, and on a kind without
  a `full` mode a `TypeError("Choose a mode for agent work on this local agent")`. The
  kernel always resolves the mode from the grant before admission, so this only guards
  callers that forget it.
- A `mode` the kind does not list: `TypeError`. Both initiators accept every listed mode.
- **Mode resolution only goes down.** An explicitly requested mode the tool does not
  support is refused; it is never mapped to another mode. Mode ids are per kind: a name
  from one tool (for example a cross-tool "safe yolo") is never translated into another
  tool's mode. Where a default is resolved implicitly (no mode given, a mode missing from
  `availableModes`, a grant's mode picked for a relaunch), the result may only be a mode of
  a tier not above the one requested or granted; if none exists, the launch is refused.
  (HAPI maps a cross-tool safe-yolo to the stronger yolo; that pattern is excluded.)
- `elevated = tier === "full"`, `mayAsk = tier !== "full"`,
  `requiresGrant = initiator === "agent"`,
  `requiresOwnerReview = initiator === "person" && elevated`.

`localAgentModeDigest(kind, mode)` returns the lowercase SHA-256 hex digest of
`sortedJson({ v: 1, kind, mode, tier, native })` (keys sorted recursively, no whitespace,
array order preserved). The exported `canonicalLocalAgentMode(kind, mode, tier, native)`
returns that JSON so the daemon can hash the mapping it will actually apply. Identical
mappings on different tools or modes have distinct digests. Any tier change invalidates
the previous digest, even when the native settings stay the same.

A new export `localAgentSpecs(): readonly LocalAgentSpec[]` returns the frozen table so
the kernel can serve it to the web and the daemon can compare its descriptors with it.
`parseTargetLaunch` validates that the pair exists in the table.

### Derived sessions (principle)

A session an agent derives from another (a sub-conversation, a peer the agent starts, a
delegated child) never exceeds its parent's actual authority. Its effective mode is the
intersection of the owner's grant, the tier actually in effect in the parent session and
this machine's local ceiling: the child gets a mode of a tier not above the parent's,
within the grant, and is refused if no such mode exists. Q1's "an agent may use what the
owner can" is an upper bound; a child session cannot be used to climb above its parent.
(Orca inherits the mode for the same tool and takes the lower value under an override.)
The peer collaboration design applies this rule concretely; batch 1 adds no derivation path.

### Batch 1 table

| Kind | Mode id | Tier | Native mapping (`native`, normative) |
| --- | --- | --- | --- |
| claude | manual (person default) | ask | from the current Claude driver |
| | plan | read-only | |
| | acceptEdits | edits | |
| | auto | auto | |
| | bypassPermissions (agent default) | full | |
| codex | read-only (person default) | read-only | from the current Codex driver |
| | untrusted | ask | |
| | default | edits (to verify: may be `auto`) | |
| | full-access (agent default) | full | |
| agy | default (person default) | ask | session mode `default` |
| | plan | read-only | session mode `plan` |
| | accept-edits | edits | session mode `accept-edits` |
| | auto | auto | session mode `auto` |
| | yolo (agent default) | full | launch flag `--dangerously-skip-permissions` |
| copilot | default (person default) | ask | session mode `agent`, no allow-all |
| | plan | read-only | session mode `plan` |
| | allow-all (agent default) | full | session mode `agent` + launch flag `--allow-all` |
| qwen | default (person default) | ask | `--approval-mode default` |
| | plan | read-only | `--approval-mode plan` |
| | auto-edit | edits | `--approval-mode auto-edit` |
| | auto | auto | `--approval-mode auto` (classifier) |
| | yolo (agent default) | full | `--approval-mode yolo` |
| kimi | default (person default) | ask | session mode `default` |
| | plan | read-only | session mode `plan` |
| | yolo | auto | session mode `yolo`: still asks before sensitive actions |
| | auto (agent default) | full | session mode `auto`: approves sensitive actions, honors explicit deny |

Claude Code and Codex rows take their `native` mapping from what their dedicated drivers
apply today, copied exactly by the T1 implementer: Claude's `--permission-mode <id>` or
`--dangerously-skip-permissions` in `launchArgs`; Codex's per-thread `approvalPolicy`
and `sandbox` in `settings` (for example `default` = `on-request` + `workspace-write`).
The drivers then read them from the table. They are pinned and digested like every other mode.

Codex `default` is workspace-write with on-request approvals: it runs commands inside
its sandbox without asking, which may make it tier `auto` rather than `edits`. Every
non-`full` tier in this table, existing kinds included, is confirmed or corrected by the
real-machine checklist before the T4 release.

Every kind offers all its modes to people and, through a grant, to agents. A grant that
names a mode below `full` warns the owner that unattended work in it may stop at a
prompt only they can answer.

Copilot `autopilot` (continuous execution without turns) is not offered in batch 1;
Copilot's `allow_all` is independent of it and is what `full` means for Copilot.

### Adding a kind or a mode

A new kind or mode is a change to this table in the SDK, which means an SDK API report
change and a changeset (`check:sdk-api`, `check:api-changeset`), and a reviewed PR whose
description states, per mode, the vendor source and the real-machine evidence for its
tier. The plugin cannot add modes: its daemon refuses to start a kind or mode the SDK
table lacks, and a plugin test asserts its descriptors map exactly the SDK's modes.
A vendor version that changes a mode's semantics needs a new review and, if the tier
changes, an SDK change before the plugin raises its tested version (Part 2, versions).

### Kernel and web consequences

- **Grant creation validates the local agent scope as a full cross product.** When an
  owner decision or delegation names `local-agents.agents`, its service scope must parse
  as `{ initiators: ["agent"], agents, modes, roots }` (schema unchanged), and **every**
  pair in `agents × modes` must pass `localAgentModePolicy(agent, "agent", mode)`. One
  invalid pair refuses the whole scope with `validation_failed` and a message naming the
  pair (for example `copilot/yolo is not a mode of copilot`). Nothing is written.
- **Grants pin what was granted.** At creation the kernel records, for every granted
  `(kind, mode)`, the mode's tier and `localAgentModeDigest(kind, mode)` in the stored
  scope (`pins: { "<kind>/<mode>": { tier, digest } }`). The kernel computes pins; a
  request that supplies `pins` is refused, so the M1 request schema stays as it is.
  `coversLocalAgent` and admission compare the pin with the current table for the exact
  pair: a pair the table no longer lists, a current tier **higher** than the pinned one,
  a changed digest, or a missing pin is **not covered**: admission fails closed and the
  owner is asked to grant again ("this mode changed since you granted it"). A tier change in either direction
  changes the version 1 digest and requires a fresh grant. The admission carries the pinned
  digest to the daemon (`ServiceAdmission.modeDigest`); the daemon computes the digest
  of the mapping it is about to apply and refuses the launch on mismatch, which also
  catches a kernel and plugin built against different SDK tables.
- **Admission** already calls `localAgentModePolicy(agent, initiator, mode)` and requires
  a live delegation covering the exact agent, mode and root for agent work. The mode of
  agent work always comes from the grant (the requested mode, which must be one the grant
  lists); a missing mode on a kind without `full` is refused. Tests cover it (core plan).
- **The web stops hard-coding modes.** The `machine-consents` response (which backs the grant dialog) carries the table
  (`localAgents: LocalAgentSpec[]`, derived from `localAgentSpecs()`); the grant dialog
  offers every kind and mode, shows tier names from i18n (zh and en) and marks every mode
  below `full` "may need your confirmation".
- **Every displayed mode id carries its tier.** The same name means different authority
  in different tools (Kimi `yolo` is tier `auto`; agy and Qwen `yolo` are tier `full`).
  Wherever a mode id is shown (grant dialog, launch and mode pickers, the full-access
  confirmation, activity and audit text, capability cards), its tier label is shown next
  to it. The kernel adds the tier from the SDK table when it serves target options, so
  the web never keeps its own copy.
- **Persisted rows** (`device_person_modes.agent/mode`, delegation scopes) keep their
  string columns; no migration. Before 0.1.0, rows naming a mode the new table refuses
  simply stop admitting.

## Part 2: the generic ACP driver (plugins `local-agents`)

### Structure

- `daemon/drivers/acp.ts`: `AcpDriver extends BaseDriver`, parameterized by a descriptor.
  It owns protocol handling. It inherits the C2 contract from `BaseDriver` and
  `sessions.ts` unchanged (see [C2 integration](#c2-integration)).
- `daemon/agents/<kind>.ts`: one `AcpDescriptor` per ACP kind (`agy`, `copilot`, `qwen`,
  `kimi`). Pure data plus small parsers; no protocol code.
- `daemon/drivers/detect.ts`: a generic detection pipeline that runs descriptor probes.
- `AGENT_KINDS`, labels and binaries derive from the descriptors plus the two dedicated
  drivers. `agy.ts` is deleted after the migration.

### Descriptor

```ts
interface AcpDescriptor {
  kind: LocalAgentKind;
  label: string;
  binary: string;                         // looked up on the login PATH only
  minVersion: string;                     // refuse older
  testedUpTo: string;                     // newest version that passed the checklist
  version: (output: string) => string | "legacy" | undefined;
  preExecIdentity?: (file: Executable) => "ok" | "legacy" | "unknown"; // before running it
  agentName?: RegExp;                     // must match initialize.agentInfo.name
  acpArgs: readonly string[];             // e.g. ["acp"], ["--acp", "--stdio"]
  // Modes and their native mapping come from the SDK table (`native`), never from here.
  stripEnv: readonly string[];            // authority-raising variables removed at launch
  login: LoginProbe | null;               // null: always "unknown"
  loginSteps: string;                     // English, actionable
  models?: ModelSource;                   // command listing models, or none
  usage?: UsageSource;                    // command reporting limits, or none
  options: OptionRules;                   // permission option handling, below
  errors: ErrorRules;                     // auth, quota, policy recognizers
  quirks: readonly string[];              // documented pitfalls, for the code reader
}
```

### Handshake and protocol version

1. Spawn through the existing launch gate (`spawnAgent` with `record`): helper `setpgid`,
   gate release only after the tree records the process group, lifeline pipe on fd 4.
   One process per tree. `cwd` is the admitted absolute canonical path checked by
   `checkDirectory` immediately before spawn.
2. Send `initialize` with `protocolVersion: 1`, `clientInfo`, and
   `clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }`.
   No elicitation capability in batch 1 (Kimi then falls back to `request_permission`).
3. Require the response `protocolVersion === 1`. Anything else ends the launch with
   "this version speaks ACP protocol N; Capybara supports 1". ACP library versions are
   irrelevant; only the wire number counts.
4. If the descriptor has `agentName`, require `agentInfo.name` to match; a mismatch ends
   the launch (a different program owns the binary name).
5. Record `agentCapabilities` (`loadSession`, `sessionCapabilities.resume`,
   `promptCapabilities`, `mcpCapabilities`) and `authMethods`. The driver **never calls
   `authenticate`**: that may start a browser flow or a device login on the person's
   machine. A missing login surfaces as an error (below).

### Opening a session

- **New tree, no stored session:** `session/new { cwd, mcpServers: [] }`. Persist the
  returned `sessionId` together with kind, tool version and absolute cwd before the first
  prompt (the existing `session` driver event, extended with version). The `sessionId`
  is the only session handle; never a PID or a Capybara id.
- **New tree, stored session:** use `session/resume` if the agent advertises
  `sessionCapabilities.resume`, else `session/load` if `loadSession`, else fail with
  "this version cannot pick a session up". Pass the stored cwd; a different admitted cwd
  fails (a conversation's directory does not change under it). Any failure, including
  "session not found", **fails the launch; the driver never falls back to `session/new`**
  (`RESUME_FAILED_MESSAGE`, as today).
- **Replay isolation:** during `session/load` every `session/update` for the session is
  history, not news. The driver drops them until the `session/load` response arrives
  (one ordered stdio stream: everything before the response is replay). A
  `request_permission` received while loading is answered `cancelled`. Replayed ids
  never reach the sink.
- **Absolute cwd everywhere:** the spawn cwd, `session/new`, `resume` and `load` use the
  same string. Relative or `~` paths never reach the tool.

### Applying model, effort and mode

1. Prefer `configOptions` from the open response. For model, reasoning effort and mode,
   find the option by its `category` (`model`, `thought_level`, `mode`) and call
   `session/set_config_option` with a value the option lists. A value not listed fails
   the launch with the offered values in the message.
2. Only when no matching config option exists, fall back to the legacy
   `session/set_model` (if `models` was returned) and `session/set_mode` (if `modes` was
   returned).
3. Mode: **every launch states the admitted mode explicitly; no tool default is ever
   relied on.** Process-level mode flags (`launchArgs`) are on the argv of every spawn,
   including the least permissive modes (Qwen gets `--approval-mode default` for
   `default`). If the SDK mapping has a `sessionMode`, the driver always sends it (config
   option or `set_mode`) after every `session/new`, `resume` and `load`, even when the
   tool already reports it as current, because tools that persist a mode with the
   session (Qwen, Kimi) or with the folder (Qwen trust) could otherwise start stronger.
   Table invariant (SDK test, invariant 5): every mode has an explicit mode flag in
   `launchArgs`, a `sessionMode`, or both; and a test asserts, per kind and mode, the
   exact argv and session settings of a launch.

### Verifying effective authority

The admitted Capybara mode is the authority. The driver confirms the session matches it
before the first prompt and keeps it matching:

- After open and after applying settings, read the current mode (config option of
  category `mode`, else `modes.currentModeId`). If the SDK mapping has a `sessionMode`
  and the tool reports a different one, set it; if it still differs or cannot be set,
  **fail the launch**. This covers tools that persist a mode with the session (Qwen,
  Kimi) and resume into a stronger one.
- A `current_mode_update` (or mode config change) the driver did not request:
  if the new mode maps to a higher tier than admitted, or to a native mode the
  descriptor does not know, **stop the tree** (`failed`, "the agent changed its own
  permission mode"). If it maps to a known lower tier, restore the admitted mode before
  the next prompt; failure stops the tree. Mode changes only happen through admission (stop, then a fresh launch).
- Launch flags cannot be observed from the session. For a `full` tree, every tool
  permission request (not a question or plan choice) is evidence that effective
  authority is below the admitted tier (for example a Copilot enterprise policy that
  ignores `--allow-all`). The driver mirrors it as an ordinary owner request and adds a
  one-line activity "<tool> asked although it runs in full access; its own policy may
  limit it". It never answers on anyone's behalf.
- Never lower authority silently for agent work: if the admitted mode cannot be applied,
  the launch fails; it does not continue in a safer mode.

### Prompting and streaming

- `session/prompt` per admitted turn with a text block. `stopReason` maps to turn ends:
  `end_turn`, `max_tokens`, `max_turn_requests` → `ended` (the last two with a short
  note); `cancelled` → `ended` after an interrupt; `refusal` → `failed`.
- `session/update` kinds: `agent_message_chunk` (text) → delta and message (as agy.ts);
  `tool_call` / `tool_call_update` → activity; `plan` → activity; `agent_thought_chunk`,
  `available_commands_update`, `usage_update` → ignored in batch 1; unknown kinds ignored.
  Updates for another `sessionId` are dropped.
- Ids are prefixed with the process nonce (as today) so a later process never repeats an
  id the kernel holds.
- Agent-to-client requests other than `session/request_permission` (`fs/*`,
  `terminal/*`, `elicitation/*`, `_`-prefixed extensions) get JSON-RPC
  `-32601`. Extension notifications are ignored.
- stderr is kept as a bounded tail for failure messages only (last line, at most 1 KiB,
  as `tree_ended.error` requires); it is never mirrored as conversation content.
- **No resend.** A prompt that errored or timed out is never sent again by the driver;
  some tools keep a failed input queued.

### Cancellation

`session/cancel` notification; every open permission request of the turn is answered
`{ outcome: "cancelled" }` and closed (`external_request_closed`, `cancelled`); the turn
end arrives as the prompt response with `stopReason: "cancelled"`. If it does not arrive
within `INTERRUPT_WAIT_MS`, `BaseDriver` kills the tree and fails the turn (unchanged).
Late messages from a killed process are dropped by the epoch check.

### Permission requests

Each `session/request_permission` is bound to the request's JSON-RPC id, the running
turn, the live tree and the process epoch.

1. Read the options actually offered. Never assume ids; never synthesize one.
2. Classify each option by `kind` and the descriptor's `OptionRules`:
   - `allow_once` → decision `allow`.
   - `allow_always` → `allow-session` **only** if the descriptor lists that exact raw
     `optionId` as verified session-scoped for a version range that contains the running
     tool's version (real-machine evidence, Q2). The classification never comes from
     `kind` alone: guessing from `allow_always` can turn a single approval into a
     persistent one (HAPI's pattern, excluded). Options whose scope is persistent (written
     to project or user configuration), unknown, ambiguous, or verified only for another
     version are **dropped**. Capybara never writes lasting tool configuration on the
     person's behalf. Qwen's `proceed_always`, `proceed_always_project` and
     `proceed_always_user` stay dropped: no evidence shows any of them is session-scoped.
   - `reject_once` → `deny`. `reject_always` follows the same scope rule as
     `allow_always`.
   - Options the descriptor marks as mode-changing (for example Qwen's
     `proceed_once_and_switch_to_default`, Kimi's plan-exit choices) are dropped: a mode
     change goes through admission.
   - Options the descriptor marks as answers to a question or plan choice → `choice`.
   - Anything else is dropped.
3. Give each kept option a Capybara id `o1…oN` and keep the map to the tool's exact
   `optionId`. The answer sends back exactly that `optionId`, so scope is preserved.
4. If no allow and no deny option survives, answer `cancelled`, close the request and
   add an activity naming the dropped options.
5. Mirror the request with the tool call title and a bounded detail (`external_request`
   carrying `treeId` and `turnId` via `sessions.ts`). Only the owner's admitted answer
   reaches `answer()`; agents, automations, peers and the driver itself never answer.
6. On turn end, cancel, interrupt, process exit or tree stop, close every open request
   (`expired`/`cancelled`), as today.

### Errors

Each descriptor names recognizers; the generic layer applies them in this order:

| Class | Signals | Result |
| --- | --- | --- |
| Not logged in | JSON-RPC `-32000` / `auth_required`, descriptor text patterns | launch or turn fails with the descriptor's login steps; detection cache marks `loggedIn: false` until the next successful turn |
| Gateway or network | HTTP 5xx, proxy, DNS, TLS or connection errors in descriptor patterns | turn fails with "<tool> could not reach its service"; login state unchanged; no retry |
| Quota exhausted | descriptor patterns for exhausted plan or credit | turn fails with "<tool> reports its usage limit is reached"; login state unchanged |
| Policy refusal | descriptor patterns (e.g. Copilot enterprise policy) | launch fails with the policy text |
| Rate limit | descriptor patterns for short-term throttling | turn fails; no retry |
| Unsupported | `-32601` on a method the driver needed | launch fails naming the method and the tool version |
| Session missing | resume/load error | resume failed; never a new session |
| Anything else | last stderr line or error message | turn fails |

The three classes "not logged in", "gateway or network" and "quota exhausted" are kept
apart in messages and state: only the first changes `loggedIn`, and none is shown as
another.

**Explicit evidence of no login fails the launch, not the first turn.** Unknown login
still starts (Q3). But when there is explicit evidence, the launch is refused before any
prompt is sent, with the login steps: a reliable probe that reported logged out (agy
`login --status` exit 1), an `-32000` / `auth_required` error during `initialize`,
`session/new`, `resume` or `load`, or a tool-specific "not logged in" message recognized
by the descriptor. For the dedicated drivers the same rule uses their own evidence (as
Orca does): Claude Code reporting `tokenSource: "none"` with no API key source in the
environment, and Codex `account/read` reporting no account. These are read from the
tools' own answers, never from credential files.

### Detection

Detection reports, per kind, `installed`, `version`, `outdated`, `loggedIn`
(`true | false | null`), `reason`, `models`, `efforts`, `modes`. It runs only explicit,
bounded commands from the descriptor, in the daemon's process group, with cwd set to the
person's home (commands) or a daemon-owned empty directory (the ACP probe). It never reads
credential files, never starts a login, never marks a directory trusted and never sends a
model request.

1. **Resolve** the binary on the login PATH (absolute entries only). Not found →
   `installed: false`.
2. **Identity before execution** (`preExecIdentity`, Kimi): inspect the resolved file
   without running it (Part 3). `legacy` → not offered, never executed.
3. **Version**: `<binary> --version`, parsed by the descriptor. `legacy` → not offered.
   Unparseable → offered with "did not report its version". Older than `minVersion` →
   `outdated: true`, not offered, with the update command. Newer than `testedUpTo` →
   offered to the person with a warning "newer than the version Capybara was tested
   with", and **closed to agent-initiated work** (below).
4. **Login probe**: the descriptor's command and exit-code mapping, or `null`. Timeouts
   and unexpected output are `null`. `null` is "unknown", never "logged out".
5. **ACP probe** (Q4): spawn the ACP command in an empty daemon-owned directory, send
   `initialize`, close stdin, kill the group after 15 s. Records protocol version,
   `agentInfo.name` and capabilities. A mismatch on protocol or identity → not offered.
   No `session/new`. An empty cwd does not make the probe side-effect free: tools may
   still create or update files under HOME (config, logs, caches); descriptors pass the
   tool's own opt-outs (for example Kimi's `KIMI_CODE_NO_AUTO_UPDATE=1`).

**Probe cache.** Every probe result (version, login, ACP probe, models) is cached per
executable fingerprint (realpath, size, mtime), the exact arguments, the host and the
account configuration (HOME, the OS user and a hash, kept in memory only, of the
descriptor's account-selecting environment variables such as `GH_TOKEN` or
`OPENAI_BASE_URL`; never their values). Successful results live until the key changes;
failures and timeouts are cached for at most 60 s so a fix shows up quickly. A cached
result never stands in for the launch's own checks: every launch re-checks protocol
version, capabilities and the effective mode from its own `initialize` and session open.
6. **Models**: the descriptor's command if any; otherwise none at detection and the
   person starts with the tool's default model.
7. **Usage**: the descriptor's command if any; otherwise `unsupported` with a reason.

### Detection and registration behavior (no layout)

- Not installed: the kind is not offered; the target list shows the install command.
- Legacy or foreign program on the binary name: not offered; explain which program was
  found and how to install the supported one. Never run it.
- Outdated: offered as unavailable with the installed and required versions and the
  update command.
- Login unknown (`null`): offered and startable by the person and by agents (Q3);
  the capability card says the login could not be checked and shows the login steps.
  A first turn that fails with an auth error flips it to logged out.
- Logged out (`false`, only from a reliable probe or an observed auth error): offered as
  unavailable with the login steps.
- Kinds or modes without native full access: the capability card, the mode picker and
  the grant dialog say "may need your confirmation"; a delegated run in such a mode shows
  the same note where the work is dispatched.
- Tier `auto` modes additionally say, on the grant dialog and the capability card: "The
  vendor decides which actions count as risky; that can change without a tool update."
  (zh and en i18n.)
- Copilot: the card notes that an organization policy can disable full access.
- Each detected kind's modes are reported from the descriptor mapped to the SDK ids;
  labels come from the plugin's i18n.

### Untested versions and agent work

Tiers are facts about the tested version range. For agent-initiated launches (role
`agent`, including relaunch and resume) the daemon fails closed when the installed
version is newer than the descriptor's `testedUpTo`: it refuses the launch with "<tool>
<version> is newer than the version Capybara was tested with; agents cannot start it
until it is tested, or start it yourself". The check runs at spawn time against the
version of the exact binary about to run (cached by realpath, size and mtime, re-read
when any of them changes), not against the last detection. An unknown version counts as
newer: if the version cannot be read or parsed at spawn (probe failed, timed out, output
unparseable, binary changed and re-read failed), the agent-initiated launch is refused
with "<tool>'s version could not be checked; agents cannot start it". Person launches
only show the warning in both cases. Detection reports the state so the target and grant views can say why
agents are blocked. A per-version owner confirmation that would reopen agent work is a
possible later addition and is not designed here. Raising `testedUpTo` requires the full
real-machine checklist on that version.

### C2 integration

The generic driver changes nothing in the admission and tree contract; it inherits it:

- **Admission**: every launch (new, queued relaunch, resume after restart) needs a fresh
  kernel admission with a new tree id, checked in `sessions.ts`. `claimLaunch()` allows
  one launch per driver instance; the daemon never launches on its own.
- **Tree**: one tree = one process group = one ACP session process. `recordLaunch`
  journals the group before the gate opens; a failed journal write kills it.
- **Deadline**: `sessions.ts` enforces the admitted deadline and refreshes; on expiry it
  calls `driver.stop()`, which kills the group. This holds while a turn waits for the
  owner on a permission request (`mayAsk` modes): the admitted deadline and the grant's
  expiry run unchanged, expiry stops the tree, closes the pending request as `expired`
  and nothing answers it. A waiting request never extends, pauses or renews a binding.
- **`tree_ended`**: published by `sessions.ts`/`trees.ts` after the tombstone, closed
  requests and verified descendant exit. The driver only reports `exited(reason)`.
- **`external_turn` and requests**: the sink receives the admitted `messageId` as
  `turnId`; `sessions.ts` adds `treeId`. ACP's own turn or request ids never appear.
- **Launch gate**: same-session `setpgid` helper, gate pipe, lifeline pipe; probes stay
  outside session groups.
- **Receipts and dedupe**: unchanged; the driver never replays an accepted turn.
- **Turn checks**: `checkDelivery()` before every `session/prompt`, including queued
  turns.

### Environment

The agent runs in the login environment minus `CAPYBARA_*` (unchanged) and minus the
descriptor's `stripEnv`. Variables that raise a tool's authority outside the admitted
mode (for example `COPILOT_ALLOW_ALL`) are removed for every launch; the full mode adds
its flag explicitly. Provider credentials in the environment (`GH_TOKEN`,
`OPENAI_API_KEY`, …) are the person's and are passed through untouched, never logged.

The person's own tool configuration (persistent allow rules, trusted folders, Qwen
settings) can make a mode more permissive than its tier on their own machine. Capybara
passes explicit mode flags where the tool has them so defaults cannot raise authority,
never writes such configuration, and says in the full-access confirmation that the tool's
own rules still apply.

## Part 3: per-tool descriptors

Versions below are research floors. The final `minVersion` and `testedUpTo` are the
versions that pass the real-machine checklist; never lower than the floor.

### Antigravity (`agy`) — migrated

- Binary `agy`; `--version` prints a bare semver. **Minimum 1.5.30** (1.5.28 adds
  `agy login --status`; 1.5.26 fixes client MCP env and header persistence; 1.5.30 fixes
  ignored user permission rules).
- Launch `agy acp`; `yolo` adds `--dangerously-skip-permissions`. agy can serve several
  sessions per process; Capybara still runs one process per tree.
- Login: `agy login --status`, exit 0 → `true`, 1 → `false`, else `null`. No offline
  guarantee. Login steps: run `agy` (or `agy acp --login` without a browser) once.
- Modes: `default`, `accept-edits`, `auto` (depends on account and OS sandbox; may be
  missing from `availableModes`: then the launch fails rather than running another mode),
  `plan`, and `yolo` as a launch flag.
- Options: kinds `allow_once`, `allow_always`, `reject_once`, `reject_always`; ids not
  stable. `allow_always` scope to be verified; dropped until verified as session-only.
- Resume and load both supported; prefer resume.
- Models: `agy models` (ids include the thinking level; no separate efforts).
- Usage: `agy usage --json` (1.5.22+); the parser is rewritten against the verified
  output, otherwise `unsupported`.
- Errors: "Authentication required" → not logged in.

### GitHub Copilot CLI (`copilot`)

- Install `npm install -g @github/copilot`. `--version` prints
  `GitHub Copilot CLI x.y.z`. **Floor 1.0.60** (ACP 0.0.397, permission flags 0.0.400,
  modes 0.0.402, load 0.0.410, MCP over ACP 1.0.25, `allow_all` applied to tools, paths
  and URLs fixed in 1.0.60).
- Launch `copilot --acp --stdio`; `allow-all` adds `--allow-all`. `stripEnv`:
  `COPILOT_ALLOW_ALL`.
- Login: no reliable probe → `null`. `gh` status is not evidence. Steps: run
  `copilot login`, or set `GH_TOKEN`/`GITHUB_TOKEN` for an account with Copilot, or a
  BYOK provider (`COPILOT_PROVIDER_*`).
- Modes: session `agent` and `plan`; `autopilot` not offered. Full access is the launch
  flag, independent of the session mode. An enterprise policy can forbid it: the policy
  error is recognized at launch; if the flag is silently ignored, the full-tree request
  rule in Part 2 applies.
- Options: `allow_once`, `allow_always`, `reject_once` (sample from 1.0.121; `allow_always`
  may be absent). Scope of `allow_always` to be verified.
- Resume: load from 0.0.410; resume only if advertised.
- Models: from `configOptions` in the session; none at detection. Usage: `/usage` is a
  session slash command only → `unsupported` at detection in batch 1.
- Known pitfalls: exiting autopilot does not revoke launch flags; `--add-dir` behaves
  differently under ACP on macOS (not used).

### Qwen Code (`qwen`)

- Install `npm install -g @qwen-code/qwen-code`. `--version` prints a bare semver.
  **Floor 0.6.1** (stable `--acp`; `--experimental-acp` is never used).
- Launch `qwen --acp --approval-mode <mode>` for **every** mode. Without an explicit mode
  a trusted folder starts in `auto` (classifier), so the default is never relied on.
- Login: `qwen auth status` was removed in 0.15.11 → no probe, `null`. Steps: run `qwen`
  once and use `/auth` (Qwen OAuth or an OpenAI-compatible provider via
  `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL`). `authRequired` errors map to not
  logged in.
- Modes: `plan`, `default`, `auto-edit`, `auto`, `yolo` (Part 1 table). The session may
  persist its approval mode; the effective-authority check runs after resume.
- Options: `proceed_once` → allow; `cancel` → deny; **`proceed_always`,
  `proceed_always_project`, `proceed_always_user` are dropped** (they persist approvals
  into project or user configuration that Capybara cannot revoke); special options such
  as `proceed_once_and_switch_to_default` are dropped as mode-changing.
- Trust: the driver never marks a directory trusted. Directory trust also gates the
  person's own MCP servers; that is the person's configuration.
- Resume and load supported. Models: `configOptions` or `set_model`; none at detection.
  Usage: `/stats` is a TUI command → `unsupported`.

### Kimi Code CLI (`kimi`)

- Install `npm install -g @moonshot-ai/kimi-code` or the official installer. `--version`
  prints a bare semver. **Floor 2.9.0.** The npm package has a single version line
  (0.1.1 in 2026-05 to 2.10.0 in 2026-12; there are not two numbering schemes). `kimi acp`
  appears in 0.9.0, but its changelog shows later fixes this driver depends on: 0.28.0
  corrected the YOLO and Auto mode descriptions, 0.33.0 moved `kimi acp` to a new engine,
  0.39.0 fixed reopening sessions and stdio MCP over ACP, 2.5.0 fixed initialization
  failing when the client sends its first request during startup (the driver does exactly
  that), and 2.9.0 fixed plan mode and kept the mode in sync when a session is restored
  (the effective-authority check depends on it) and stopped failed turns from ending
  silently. Orca uses 2.5.0; this design takes 2.9.0, and the checklist may raise it.
- **Only the new implementation is supported.** The retired Python `kimi-cli` (archived at
  1.52.0) installs the same `kimi` name, prints `kimi, version X`, and when run bare
  downloads and runs a migration installer. Detection therefore:
  1. Resolves the file and reads at most its first 256 bytes **without executing it**.
     A Python shebang, or a path inside a `uv`/`pipx` tool environment, is `legacy`.
  2. Only then runs `kimi --version`; output of the form `kimi, version X` is `legacy`.
  3. The ACP probe and every launch require `agentInfo.name` to be `Kimi Code CLI`.
  Bare `kimi` is never executed, by detection or by the driver.
- Launch `kimi acp` with `KIMI_CODE_NO_AUTO_UPDATE=1` in the environment of every launch
  and probe (it disables the update check, background install and prompt). It is not
  evidence against the legacy migration installer, so the legacy rules above stay.
  Windows (needs Git Bash) is out of scope.
- Login: no reliable probe → `null` (`kimi provider list` shows configuration, not a valid
  login). Steps: `kimi login`. Error `-32000` on `session/new`/`load` → not logged in.
- Modes: `default`, `plan`, `yolo` (tier `auto`: still asks before sensitive actions),
  `auto` (tier `full`: approves sensitive actions, honors explicit deny).
- Options: `approve_once`/`allow_once` → allow; `approve_always`/`allow_always` are
  session-scoped per the source → `allow-session` once verified; `reject` → deny.
  Plan choices (`plan_approve`, `plan_revise`, `plan_reject_and_exit`, `plan_opt_N`) and
  questions arrive on the same channel: question and plan options are `choice`, except
  those that leave plan mode, which are dropped as mode-changing. In unattended `full`
  trees a question still waits for the owner; the driver never answers it.
- Resume, load and fork exist; fork ignores cwd and MCP (not used).
- Models: `configOptions` (`model`, `thinking`) or `set_model`; detection may list
  configured models with `kimi provider list --json` (configuration only).
  Usage: `/usage` → `unsupported` at detection.

### Batch 2 extension points

The descriptor already covers what batch 2 needs: date-hash versions (Cursor), binary
aliases whose identity must be checked (`agent` vs `cursor-agent`), tools whose process
shares injected state across sessions in one directory (OpenCode: one process per tree
already isolates it), tools without `load` (DeepSeek Harness: resume only) and tools
without modes (DeepSeek Harness: no `sessionMode`). Kinds without a `full` mode enter
the SDK table without `agentDefault`; agents use them in granted modes, prompts go to the
owner.

## Real-machine checklist

Run per tool on macOS (and Linux where available) before setting `minVersion` and
`testedUpTo`. Use a scratch project directory; record versions and transcripts (without
credentials) in the plugin PR.

1. Detection: installed/missing, version parse, outdated message, login probe with and
   without credentials, offline (network off: probe stays bounded, result `null` or
   `false` as specified), no TTY.
2. Kimi only: with the Python `kimi-cli` installed first on PATH, detection reports
   legacy and the file is never executed (check with `fs_usage`/`strace` or a wrapper
   that logs invocations).
3. ACP probe: protocol 1, `agentInfo.name`, capabilities match the descriptor.
4. Every Capybara mode: launch, read the effective mode, run one edit and one shell
   command, record which prompts appear. Confirm the tier, **one by one for every
   non-`full` tier as well**, including the existing kinds (Codex `default` may be
   `auto`: it runs sandboxed commands without asking). Check the argv and session
   settings carry the admitted mode explicitly. Qwen in a trusted folder with
   an explicit `--approval-mode default` must ask.
5. Kimi `yolo` vs `auto` on a sensitive command: `yolo` asks, `auto` does not.
6. Copilot `--allow-all` with and without an organization policy that disables it (if
   an account with such a policy is available); with `COPILOT_ALLOW_ALL=1` in the login
   environment and a `default` launch: it must still ask.
7. Permission options: record ids, kinds and names for edit, command and network
   requests; verify the scope of every `allow_always`/`reject_always` by its raw
   `optionId` and the tool version (does it survive a new process? does it write a
   file?). Only options proven session-scoped enter the descriptor, with that version.
   Record the login evidence each tool gives when signed out (error code, message), and
   sample gateway and quota errors where they can be provoked.
8. Resume: new session, stop, resume in a new process; load where resume is absent;
   history is not mirrored twice; an unknown id fails without a new session; resuming
   a session last run in a stronger mode comes back in the admitted mode.
9. Cancel mid-tool-call and during a pending permission request; interrupt and queue.
10. Auth failure mid-session (revoke the token) gives the login steps.
11. Model and effort: offered values, setting via `configOptions` or legacy, refusal of
    an unlisted value.
12. Process tree: a tool that spawns subprocesses is fully reaped on stop and on daemon
    death (lifeline).

## Maintainer setup (batch 1)

Install on the test Mac, then sign in interactively once in a terminal (Capybara never
signs in for you):

- **Antigravity:** `curl -fsSL https://antigravity.google/cli/install.sh | bash` (or
  the installer you already use) to reach ≥ 1.5.30; `agy --version`; `agy login --status`;
  if it exits 1, run `agy` and sign in with Google.
- **GitHub Copilot CLI:** needs a Copilot subscription, and for an organization account
  the Copilot CLI policy enabled. `npm install -g @github/copilot`; `copilot --version`
  (≥ 1.0.60); `copilot login` (device flow), or export `GH_TOKEN` for a token with
  Copilot access. Then `copilot` once in a scratch directory to accept first-run prompts.
- **Qwen Code:** `npm install -g @qwen-code/qwen-code`; `qwen --version`; run `qwen`
  once in a scratch directory, `/auth`, choose Qwen OAuth or an OpenAI-compatible key;
  `/quit`. Do not mark your projects trusted for the test unless you are testing trust.
- **Kimi Code:** first check `which -a kimi`. If any entry is the Python `kimi-cli`
  (`kimi --version` prints `kimi, version …`; do **not** run bare `kimi`), remove it with
  `uv tool uninstall kimi-cli` or `pipx uninstall kimi-cli`. Then
  `npm install -g @moonshot-ai/kimi-code` (or `curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash`);
  `kimi --version` (≥ 2.9.0, bare semver); `kimi login`.

Each package's Node.js requirement is in its `engines` field; the login PATH the
device daemon sees must find the same `node` the shell uses.

## Rollout

- T1 (SDK table) and T2 (kernel enforcement) are trust-boundary changes, each reviewed
  alone. T1 changes the SDK public API: `pnpm gen:sdk-api`, `check:api-changeset` and a
  changeset bumping `@capybara-hq/plugin-sdk`.
- The catalog format version does not change. If the `local-agents` permission review
  lists kinds or modes (or its manifest text names the tools, as the description does
  today), adding tools changes the revision review hash and the super admin reviews the
  new revision. If the plugin is ever in a bootstrap preseed, its digest changes and the
  prod and dev upgrades need re-approval. Each daemon change also needs fresh owner
  consent per device (existing rule).
- Before the cumulative version PR merges, confirm the release order with architecture
  review and the device line.

## Risks

- **Mode semantics drift across vendor versions.** Tiers are reviewed facts about a
  version range. A vendor can change what a mode name means (Kimi already did between
  implementations). Mitigation: agent-initiated launches fail closed above `testedUpTo`,
  person launches warn, the checklist runs on every `testedUpTo` bump, and the full-tree
  request signal stays. A silent widening inside a tested name cannot be
  observed at runtime. This includes vendor-side changes with no tool update at all:
  modes of tier `auto` delegate decisions to a classifier or sensitivity rule that may
  run on the vendor's servers, so what they let through can change at any time; the
  product says so next to every `auto` mode. Changes to the native mapping itself are
  caught by grant pins.
- **Launch-flag authority is unobservable.** Copilot and agy full access are flags; only
  the absence of prompts shows them working.
- **Persistent tool-side approvals.** Dropping persistent options prevents Capybara from
  creating them, but the person's existing rules still apply.
- **Unknown login** is the norm for three of four tools; first-turn failures replace a
  reliable pre-check.

## Maintainer decisions (2026-12-15)

- **Q1** Agents may use every mode the owner can pick for a new conversation with that
  tool, bounded by the owner's grant (`agents × modes × roots`, expiry, strict cross
  product). Tools without native full access are not person-only; prompts during agent
  work go to the owner and the product says "may need your confirmation". This replaces
  the earlier "agents use only native full" proposal (architecture review re-checks it).
- **Q2** Offer an allow-always option only when the real-machine checklist confirmed it is
  session-scoped, as `allow-session`; never offer options that persist approvals.
- **Q3** Unknown login does not block starts (person or agent); the first failed turn shows
  the login steps.
- **Q4** Detection may run the ACP `initialize` probe in an empty daemon-owned directory
  with cached results; the legacy Python `kimi` is never executed.

Implementations in HAPI and Orca are being surveyed for these four points; their findings
may refine details without changing the decisions.

## AGENTS.md rules touched

- **Device access (`ctx.deviceAccess`):** unchanged in text. Agent-initiated work still
  requires a scoped grant from the owner; the grant names the exact kinds, modes and
  roots, validated as a strict cross product against the SDK table.
- **Public API reports:** the SDK's `conversation-target` exports change
  (`LocalAgentKind`, `LocalAgentTier`, `LocalAgentModeSpec`, `LocalAgentSpec`,
  `localAgentSpecs`, `assertLocalAgentSpecs`, `tier` and `mayAsk` on the policy result): `pnpm gen:sdk-api`
  and a changeset bumping `@capybara-hq/plugin-sdk`.
- **Web UI:** the grant dialog reads the table from the kernel instead of a copy; tier
  names go through i18n (zh and en).
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- Stored scopes or person modes the new table refuses get no compatibility path and no
  migration (before 0.1.0).
- **Language:** model-facing text unchanged; driver error texts are English, UI texts
  i18n.

## Sources

ACP: [session setup](https://agentclientprotocol.com/protocol/session-setup),
[initialization](https://agentclientprotocol.com/protocol/v1/initialization),
[tool calls and permissions](https://agentclientprotocol.com/protocol/v1/tool-calls).
Antigravity: [ACP guide](https://antigravity.google/docs/ide/extensions/acp/),
[CLI changelog](https://github.com/google-antigravity/antigravity-cli/blob/c41a9ac00a3e6f59dac39b694747df65e415c404/CHANGELOG.md).
Copilot: [ACP server](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server),
[allowing tools](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/allowing-tools),
[changelog](https://github.com/github/copilot-cli/blob/ec33a3025ed18084949a1efb16dd63517bec88be/changelog.md),
[permission sample #5678](https://github.com/github/copilot-cli/issues/5678).
Qwen Code: [approval modes](https://github.com/QwenLM/qwen-code/blob/77b7fea67ec60c81fb23e5c09b5e31f9cdfa3e54/docs/users/features/approval-mode.md),
[ACP permission options](https://github.com/QwenLM/qwen-code/blob/3c40fb03a67fc5f5400bd2bdbca8bb462fb164e3/packages/cli/src/acp-integration/session/permissionUtils.ts).
Kimi Code: [kimi acp](https://github.com/MoonshotAI/kimi-code/blob/eebb92b30ae44f5a2bce47bb66d78593943bfee2/docs/en/reference/kimi-acp.md),
[modes](https://github.com/MoonshotAI/kimi-code/blob/eebb92b30ae44f5a2bce47bb66d78593943bfee2/packages/acp-server/src/modes.ts),
[approval](https://github.com/MoonshotAI/kimi-code/blob/eebb92b30ae44f5a2bce47bb66d78593943bfee2/packages/acp-server/src/approval.ts),
[migration from kimi-cli](https://moonshotai.github.io/kimi-code/en/guides/migration).
