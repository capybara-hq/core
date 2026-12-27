# Start a detected local agent without registration

Refs #2410. This replaces the manual add requirement for personal conversations in
[the original design](2026-12-01-local-agents-design.md). It does not enable delegated use.
The owner wants a person to pick an installed tool in a new chat and see the options it offers.
Device and directory grouping, slash commands and changes to existing session controls have
separate design and acceptance work.

## Observations

In the official local-agents plugin, target.ts returns no targets when addedAgents is empty.
The start path also rejects a missing addedAgent. The page can already detect installed tools
before any preferences exist. The kernel re-lists targets at creation and checks device options.
The target list is also read by existing conversations. Simply asking every device to start its
service on every read can prompt the owner while opening unrelated conversations.

## What a person sees

- On a device whose local service is running, detected tools appear directly in the existing
  picker. A person can start a conversation without visiting the management page. The management
  page lists the same detected tools with defaults, visibility and available quota information.
- The selected device determines the options. Keep model, effort and mode distinct. Inherit the
  device effort list only when the model omits it. An empty list disables effort. Do not submit
  an invalid preference or transfer it to a different device or provider.
- Preserve an explicitly chosen location. If a tool is unavailable there, never silently move the
  draft to another device or agent. Leave the draft intact and explain the next action.
- Keep setup, service guidance and explicit single-device startup on the plugin page. File
  approval stays on device details. The home Composer keeps its existing agent and location
  controls. No setup shortcut or approval prompt there. Refresh the choices on return.
  Never require a second per-tool add.
- The visual owner confirms the shared interaction with the maintainer at all size classes before
  layout work. Reuse the shared Composer. The management surface should offer settings and a
  reversible visibility control without an add checklist.

## Stable management reads

A running device can report new usage while its tool list is unchanged. In rc.23 a passive
refresh asked the kernel to ensure a running service again. The intermediate waiting state
hid every chat action. Sorting by remaining quota also moved tools after the response.

- Keep one device heading. Give each tool a stable place independent of usage, readiness
  and refresh timing. Keep the previous observation and its time visible during background
  work. A previous observation never authorizes launch. Recheck before starting.
- Read only a running service for routine detection and quota updates. A slow quota source
  must not block the tool list or imply a service restart. Show a concrete action only when
  needed. Distinguish device offline, service unavailable, tool sign-in and stale usage.
- Preserve the ten-minute current and thirty-minute historical limits for eligible usage.
  Keep unsupported readings out of the list and explain the reason in details. Never use
  an old number after reset, loss of authority, a reported error or device disconnect.
- Within the plugin, load a dedicated setup view for exactly one owner device. Its status
  query reads existing observations without requesting a start, claiming work or mounting
  fleet queries. Revalidate the device at explicit startup. Reject an invalid id without
  falling back to all devices. A waiting start alone does not prove a pending file decision.

## Discovery, preferences and authority

Use the existing organization and account scoped personalDevices result as the outer boundary.
Join by exact device ID and known tool kind. Never infer installation from a label or a path.
Treat stored defaults and showInPicker as preferences. An installed tool without a preference
uses the existing safe defaults. Preserve explicit hides and valid saved preferences, including
while the device is offline. Do not recreate a hidden tool on refresh. A previously deleted row
cannot be distinguished from a never-created row. Do not claim historical deletion proves a hide.
Replace removal from the picker with a persistent hide. A reset of defaults must preserve visibility.
Only explicit settings actions write preferences. Keep the existing table and owner keys.

A passive picker read must not request new machine consent. Restrict new automatic probes to a
confirmed running service on the owner's online device, with host services enabled and no rotation,
pending start, denial or block. Use the existing guarded detection path without a start-on-miss
fallback for passive discovery. Respect shared refresh claims and the existing freshness interval.
Preserve explicit owner retry for failed startup. No directory scan, account sign-in, automatic
approval, session creation or quota probe for every detected tool merely because the picker opened.
Management may request quota via its existing scoped refresh mechanism for visible eligible tools.

Use the same eligibility and option resolution for listing, first start and settings validation.
Separate installation, login and reachability. Keep the existing unknown-login policy and sign-in
guidance. Never label unknown as verified. A negative detection, explicit sign-out, obsolete
version or revoked ownership cannot become launchable through a preference. A cold cache alone
does not prove readiness. A stale detection may seed display during revalidation but must not
authorize a new start on its own. Permit a bounded fresh read for the chosen device and fail
closed with a retry path when it cannot be confirmed. Preserve unverified-version warnings.

Revalidate the owner, target, device, options and machine policy at the existing authority boundaries.
Keep the kernel mode review, per-message identity, grant revision, approved directory, stop and
archive behavior. Use the recorded conversation for an idempotent retry. Hiding a tool must not
rewrite a running session, cancel work, grant access or erase its history. Distinguish the ability
to launch from the ability to inspect and stop an existing session. No automation or peer access
is implied by picker visibility.

## Delivery and acceptance

Deliver plugin discovery and preferences as one compatible release. Review the Web cold-start
experience against the released target API and gate shared layout changes on visual confirmation.
Owner acceptance on a clean preference state must not remove existing production preferences.
Use isolated fixtures for absence and race cases, and an explicitly prepared owner device for the
real first-use check. Record which CLI and version exercised each outcome. Keep the original
six-provider matrix and track pending items explicitly.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- Keep scoped reads and transactional writes, shared claims and owner-only host-service checks.
- Preserve plugin SDK boundaries and the existing target wire format. No migration is planned.
- Design components and bilingual copy only. No Web import from the plugin or kernel.
- Use deterministic tests, changesets and independent high-risk review for device authority.
