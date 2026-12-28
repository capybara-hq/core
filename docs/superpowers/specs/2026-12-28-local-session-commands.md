# Local session commands and usage hints

Part of #2410. The owner wants to see the commands of the selected tool and how to
use them, including resuming a Codex goal. Discovery, invocation and a successful
outcome require different evidence. This design starts with an internal driver
catalog. No client, public protocol or execution change ships in the first phase.

## Evidence and boundaries

At core 389995081, ConversationView passes textOnly for external conversations.
ComposerBar omits its trigger and skill resolution in this path. General removal
of that guard would also enable unrelated attachments and native skill handling.
At plugins b95be591, none of the six drivers publishes a session command catalog.

For comparison, [HAPI's per-tool table](https://github.com/tiann/hapi/blob/v0.36.7/shared/src/slashCommands.ts)
and [Codex parser](https://github.com/tiann/hapi/blob/v0.36.7/cli/src/codex/utils/slashCommands.ts)
distinguish built-ins and commands from other sources. Its
[shared Codex implementation](https://github.com/tiann/hapi/blob/v0.36.7/cli/src/codex/shared/root.ts)
uses goal RPCs. A local offline export with Codex 0.180.0-alpha.5.1
(`codex app-server generate-json-schema --out <empty-directory>`) includes
thread/goal/get, thread/goal/set and thread/goal/clear in ClientRequest.json.
Set and clear accept a mutation origin. The schema explicitly says missing
provenance supplies no user authorization. A schema alone proves neither account
availability nor continued work after resume.

| Driver | Candidate source | Required evidence before enabling an action |
| --- | --- | --- |
| Codex | Reviewed adapter mappings for the exact supported protocol and version | Isolated app-server lifecycle, explicit user origin on mutations, same-thread readback and actual progress after resume |
| Claude Code | The current process's system init slash_commands, when present | Distinguish skills, local-only actions, actual command results and replayed inputs |
| Antigravity | Its own ACP available_commands_update | Its advertised names, argument hints, dispatch and result in the selected mode |
| GitHub Copilot | Its own ACP update | Authentication, mode, command result and restart behavior for Copilot |
| Kimi Code | Its own ACP update | Confirm the selected provider and subscription behavior separately from CLI login |
| Qwen Code | Its own ACP update | Check its actual arguments and result after resume and a directory change |

A missing report means unknown. An empty report explicitly withdraws the list.
Never import a sibling tool's catalog, infer support from a model name or scan
home directories for prompts. Discovery must add no launch, login, model request,
filesystem read, polling or permission grant.

## Phase one · Driver-local evidence

Inside the local-agents daemon, bind a catalog to one driver instance, process
generation and confirmed session. The enclosing session owns the placement and
working directory. Drop it on end, restart, identity or scope change, including
changes of account, model, mode or directory. No serialization into resume data,
events, usage, logs, shared inventory or liveness observations. A fresh instance
starts unknown even if the tool reuses a session ID. An accessor returns a
defensive snapshot for the current binding only.

Represent observations with an explicit source and a list of name, optional
description and optional argument hint. Track argument availability separately.
For Qwen 0.30.9, input null and an input object with an empty hint differ.
Missing input evidence stays unknown. These are inert plain text. Omit absent
fields. Accept a single optional leading slash, preserve spelling and namespaces,
reject whitespace in names, path separators, controls, bidi overrides and
ambiguous case-folded duplicates. Permit letters, numbers, underscore, dash,
period and colon in names, starting with a letter or number. Bound UTF-8 bytes
to 96 per name, 512 per description, 256 per hint, 128 entries and 32 KiB for
the serialized snapshot. Refuse an invalid or oversized replacement as unknown,
clearing the previous snapshot. Ignore unrelated protocol properties. No raw
provider payload, links or executable templates survive as structured fields.

For ACP, accept only session/update for the exact active session and epoch,
including outside a prompt. A notification received before the session is known
cannot establish its identity. During a pending open, stage at most one bounded
candidate with an explicit ID for that epoch. Adopt only on an exact match after
the open succeeds. Clear on failure. Never let an old staged update overwrite a
newer matched one. Keep approval, mode, text and plan dispatch unchanged.
For Claude, associate names only with a verified system init for that process and
session. Never reuse the short-lived model or account probe. For Codex, keep
reviewed syntax fixtures separate from live reports. No synthetic positive
catalog from a version check. Future mappings must cover more than one command.

## Subsequent delivery gates

1. A separate reviewed SDK and kernel design must define owner-only command
   reads, bounded freshness and ordering, revalidation at invocation, invalidation
   across replicas and a typed, deduplicated operation with an observable result.
   Recheck organization membership, owner, placement, process, directory, policy,
   current mode and command revision. The browser cannot provide an RPC method,
   session ID, authorization provenance or arbitrary executable. Keep command
   payloads out of passive status channels. Refuse ambiguous outcomes without
   automatically retrying a mutation.
2. In the shared Composer, offer matching commands and usage on a leading slash
   in plain text. Selection fills the draft. Only explicit submission may invoke.
   Retain arguments and draft on rejection, scope changes and cancellation.
   Keep native skills, connector prompts and compact handling in their original
   context. Provide a deliberate way to send literal slash text. Never silently
   downgrade a recognized action into model text. Resolve collisions explicitly.
   Require maintainer confirmation of the interaction and copy at compact,
   medium and wide sizes, both themes, including keyboard, touch and screen reader.
3. Codex acceptance covers viewing an absent or present goal, setting an objective,
   pausing, resuming and clearing. Check the exact thread, durable status and
   subsequent work. A clear response carries a boolean. A completed, blocked or
   budget-limited objective needs explicit handling. Never clear an existing goal
   to make a replacement succeed. Validate ambiguous subcommands before submission.
   Keep read-only mode and all permission prompts. No model-forged user actions.
4. Record the six separate driver runs, including unsupported reasons, versions,
   result evidence, late events, reconnection and cross-account negatives.
   Ship readers before producers and verify compatible artifacts before activation.
   Real approvals and acceptance stay with the owner. Track design, protocol,
   rendering, actual invocation and device acceptance independently.

## Stopping a Codex goal

The owner chose a single Stop gesture. When an active Codex goal owns the
current turn, pause the goal and interrupt that turn. Preserve the objective
for explicit manual resume. Never clear the goal or automatically reactivate
it after a reconnect, restart, refresh or canceled confirmation. An ordinary
turn without a goal keeps its existing stop behavior. No other driver inherits
these commands.

In three isolated trials per case with Codex 0.180.0-alpha.5.1 on Linux ARM64
and a loopback model, interrupting a turn left the goal active at both reads.
No new turn appeared in the next 800 ms. That interval does not establish
inactivity. A pause followed by an interrupt produced a paused goal and an
interrupted turn. Activating a paused goal started work without a new user
message. Clearing during a turn did not stop that turn. These are protocol
observations, not Mac or platform acceptance.

Treat the two effects as independently observable. Prefer pausing first to
avoid scheduling more work. Bound the pause by the existing stop deadline,
reserving time for interruption even if pausing fails. An unchanged live
turn is still interruptible when the goal read fails. Never let a delayed
stop hit a successor turn. Acknowledgement alone proves neither outcome.

| Readback for the intended goal | Evidence for the pinned turn | Owner sees |
| --- | --- | --- |
| Paused | Interrupted | Paused and stopped, with a manual resume action |
| Paused | Ended before interruption | Paused, turn already finished |
| Paused | Still running or unknown | Paused, stop still unconfirmed |
| Active | Interrupted | Turn stopped, goal still active and may continue |
| Unknown or changed | Interrupted | Turn stopped, goal status needs a fresh read |
| Any | Different turn running | The new turn is running, do not label the conversation stopped |

Preserve real terminal, blocked and budget states. A missing goal after a
pause is not proof of a successful pause. When no turn is running, pausing
an active goal remains an explicit action. Resume can cause immediate work.
It must honor the same owner, workspace, authorization and pending-request
checks as starting a turn. Explicitly clearing a goal is a separate action.

The [control plan](../plans/2026-12-28-codex-goal-controls.md) separates
offline adapter verification from transport, UI and owner acceptance.

## AGENTS.md rules touched

The plugin uses SDK boundaries only. The initial phase has no new kernel route,
model-visible input, SDK surface or grant. Later phases require their own plans,
contract checks, English model-facing text, localized Web copy, owner authorization
and transactional effects. Preserve append-only replay and the existing device
login ceiling. Do not enable hidden command execution through discovery.

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
