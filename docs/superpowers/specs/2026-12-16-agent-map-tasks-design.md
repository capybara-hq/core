# Composer agent map and background tasks

At 28264c69c the composer hides the map until a dispatch. Give the signed-in owner of an
internal root chat one stable way to inspect the main agent and its work. This updates the
[agent map](2026-11-06-agent-map-design.md) entry and task rows. Keep the existing dialog,
agent navigation and properties panel.

## One button in the composer's bottom controls

Use the existing AgentsChip position after quick actions, before the model picker on wide
screens and in the extras row on compact screens. One ghost button opens `#agents`.
Its localized name and tooltip start with “Agent map” and include every visible count and
the existing agent activity summary when applicable. Keep the dialog indication.

| Sub-agents | Root tasks | Visible button | Map below the main agent |
| --- | --- | --- | --- |
| 0 | 0 | Map icon alone | Nothing |
| 3 | 0 | Map icon and 3 agents | Existing agent branches |
| 0 | 1 | Map icon and 1 task | 1 background task and its row |
| 3 | 2 | Map icon and separate 3 agents and 2 tasks labels | Agent branches and a separate counted root task group |

Omit zero groups and child-only hints when childless. Keep agent activity distinct from task
status. Compact labels may use distinct agent and task icons with numbers. Never collapse the
two into a total. Keep quick actions, device, model, mode and send controls reachable.

## Count the rows people can inspect

Keep `agentsSummary`'s distinct descendants at all depths, excluding the root. Project the
existing enabled root task list once, newest first, keeping only `subagentId === null`.
Pass those rows to level one and their length to the button. Include every listed status,
including completed tasks. The store excludes reservations without an operation id. Events
enable the query but never supply counts. Without data omit the task count. Keep cached rows
during refresh. A finish changes status in place.

The API marks ownership relative to the queried conversation. At level two retain the same
null filter on that child's list and its existing order. Even when a parent is absent from
the properties list, its tasks stay out of the root group. One child with two tasks and one
root task means one agent and one task. Keep the full list for task lookup.

## Opening and leaving

Keep `ownsAgentMap` at route prefetch and render. Unknown session or owner, another viewer,
external chats and child pages expose no map entry or map reads, even with a warm cache or
pasted hash. Preserve independent timeline and properties reads. Defer hash decisions while
identity loads. Clear denied map targets once resolved. Retain existing dispatch, partial
history and nested wait reads. An empty button or a background task alone triggers no tree
read. Opening an authorized map, including by hash, can read the tree without a dispatch.
Closing ends that extra demand. Preserve loading, failure and underlying panel restoration.

The kernel's `conversationTree` seeds level zero. `readAgentTree` accepts a live parentless
chat without a dispatch and initializes `children: []`. Verify that response over HTTP.
Show the real main agent even before its first run. A missing child id falls back to level
one. Keep the root informational. Never invent a root on failure.

An idle root with neither run timestamp has no status dot or completion announcement.
The API also reports idle after success. Retain the completed dot and accessible label
when the run has ended. Verify both states on cold hash opens as well as button opens.

While the owner keeps the map open, refresh the tree on root run starts and endings even
without children. Status and token count must settle without reopening. If a transition
arrives during a read, coalesce changes into one follow-up after that read settles.
Discard pending refreshes on close, conversation change or loss of eligibility. Task updates
alone do not trigger tree reads.

## Dismissal and task selection

Keep the underlying panel and its Back destination across all map levels. Escape goes from
transcript to summary to tree, one level at a time. At tree level Escape dismisses the map
and restores the opener. After dismissal over a task opened from the finished list, Back
must still return to that list.

Make each available task row a single keyboard button with status, description, existing tool
label, duration and chevron. Selection leaves the map for the existing background task target
by id, as in the transcript. Preserve history, panel or sheet, output checks, stopping rules,
missing task and unavailable output fallbacks including last lines. Direct selection drops
the covered panel's list origin and moves focus into the destination sheet when present.
No output prefetch or new map actions for stopping.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.

- Web UI and shells. Use design components, token CSS and responsive first paint in design.
  Reuse query keys and mutations. No kernel, API or permission changes.
- Language and tests. Localize English and Chinese including accessible names. Verify keyboard,
  menus, zero reads and layouts at 390, 768 and 1280 px. Use deterministic fixtures.
- Visual changes follow design spec §§9–10. Only reference-update and visual-update commit
  rendered references and baselines respectively. Include an image changeset at implementation.
