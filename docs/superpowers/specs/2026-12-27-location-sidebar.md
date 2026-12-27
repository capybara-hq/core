# Conversations by working location

Refs #2410. The maintainer accepted the dark desktop and light touch previews on December 27.
This replaces the agent grouping in the shared conversation sidebar. The full conversation
history page can keep its time sections. The [first chat](2026-12-27-local-agent-discovery.md)
flow owns tool selection and setup. No collaboration or self-iteration work is included.

## What the person sees

There are two levels. A header shows a folder, **device · directory**, a matching conversation
count and a plus action. Without a selected project, show the device alone with a device icon.
Conversations from native and local agents appear directly beneath the header. No agent
subgroups. Most recent activity comes first at both levels. A group can be collapsed.
Only show **Unbound** (未绑定设备) for conversations without a device. A deleted device keeps
its own historical group. Never move those rows into Unbound or a new machine of the same name.
Show a safe unavailable label when the old device name cannot be displayed.

Use the existing sidebar, filters, archive view, pagination, action menus and drawer. A row has
a compact agent icon, title, and a trailing relative time. Keep title space by replacing time
with **Needs reply** (待回答) or **Needs approval** (待审批) when the viewer can act. Surface
both in the accessible description when both exist, with approval taking visual precedence.
Use a neutral pending label for an unknown request kind. Do not move waiting rows to a separate
list. Keep an unread dot distinct from the status on the avatar. On a collapsed header expose
outstanding actions without opening it. Use bilingual labels and the existing design palette.
Keep focus, touch actions, hover margins and truncation usable at the current sidebar width.

An active turn gets a breathing green dot with a rotating arc. A confirmed live, idle process
has a hollow green dot. A known stopped local process gets the power symbol. Explain whether
a new message can restart it or a new conversation is required. Unknown liveness has no green
indicator. Native conversations have a run state, not necessarily a persistent child process.
An action required from the viewer always remains visible. Respect reduced motion and provide
text equivalents without relying on color or hover.

## Location identity and reads

Use the stored device ID and exact bound project path. A device without an explicit directory
is a distinct location from a project at the default workspace path. Display the project name
when safe and disambiguate collisions. Never infer a path from a tool call, title, agent name
or device label. Two names for the same path on one device represent one location. The newest
visible binding supplies the displayed name. A rename or a replacement must be revalidated.

The kernel owns grouping, counts and continuation. Apply org, account, visibility, serving
extension, deletion, archive and filter conditions before grouping and again for each row
returned by a lateral or continuation query. The current single-agent lateral join implicitly
restricts visibility by agent. A location join alone would expose hidden rows. Use a stable opaque
location key scoped to the org and account. Keep absolute paths out of URLs, logs and collapse
keys. Never use the key as a grant. Resolve it against current visible bindings for each request.
Return row identity and avatar with each page. No device probes, process starts or per-row network
calls on list, count, prefetch, filter or collapse.

Order groups by latest matching activity then key, and conversations by updated time then ID.
A moving cursor must not duplicate a conversation. A vanished cursor triggers a bounded refresh
without widening the filter. Recheck access to loaded overflow rows on refresh. Partition cache
and expansion state by org, account and view. Preserve recent agent choice separately from
grouping. The new chat row must still order agents by that viewer's history across locations.

## Start here

A group's plus creates a draft only. It carries the location via an owner-scoped reference,
resolved on the server. Keep the usual agent choice available for that location. An explicit
tool pick must never silently fall back to another agent, machine, project or free mode.
Keep the draft while data is loading or unavailable. Do not inherit a previous conversation's
permissions or automatically approve anything. Only offer creation for a usable device and a
still valid binding. No plus on Unbound or a deleted machine. Omitting a device can cause
the kernel to provision a default and is not an instruction to launch unbound.

On submission resolve the reference again, verify the selected device and compare the recorded
project name and path to the current binding before creating a conversation. The ordinary
first-message checks for tool, model, effort, mode, grants and owner review still apply.
A replaced directory must not inherit file references, file listings or launch approval.
For an incompatible or lost binding, preserve the draft and require an explicit choice.

## Evidence for status

- Use current native run and external turn events. A parent waiting for a child can still be
  working. A resolved or closed request must disappear even after reconnect. A waiting turn by
  itself does not identify who should act. Classify open requests by typed purpose and current
  viewer authority. Never parse display text. Keep missing purpose generic. Do not send request
  bodies or tool arguments in the sidebar.
- Keep activity separate from local process state. An interrupted turn can be marked idle during
  daemon recovery. Only current session evidence for the bound owner, device and service generation
  can establish that a process is alive. Invalidate obsolete evidence on restart, disconnect,
  revocation or archive. A device heartbeat and a successful turn alone prove no such thing.
  Do not add list-driven probes. Confirm loss and recovery with an actual daemon before acceptance.
- Mark output unread only after a new user-visible assistant response. Track a monotonic owner
  read position against committed output. Acknowledge only content actually seen in the visible
  conversation, never route warming, a background tab, self sends or hidden tool traffic.
  Avoid a backlog of newly unread historical rows at rollout. Acknowledgement must not reorder
  conversations, change model input or dismiss an unanswered request.

## AGENTS.md rules touched

- Preserve org and owner scope, transactional writes, outbox delivery and multi-replica ordering.
  New owner data requires a forward migration with forced RLS. Applied migrations stay immutable.
- Device access remains with the owner. Store no process handles or credentials in the browser.
  Extension and Web access stay within SDK and HTTP contracts. Regenerate reports and add
  changesets for public API changes.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- Design owns styling, breakpoints and interaction primitives. Web consumes typed queries and
  mutations. Provide zh and en copy. Keep visual updates in the prescribed workflows.
- Use deterministic regression tests, the required test lists and independent review of
  authorization and schema changes. Include an image changeset for runtime Web changes.
