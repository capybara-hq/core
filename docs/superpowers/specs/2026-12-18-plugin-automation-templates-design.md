# Plugin automation templates

Date: 2026-12-18. Status: draft for review.

## 1. Why

A plugin can ship who does the work (agent templates, `agents/<name>.md`) and what happened (a trigger
source, `ctx.triggers.emit`), but not when to wake which agent. Automations exist only as rows a member
creates by hand (`origin = person`) or the kernel creates from an acceptance rule for a directed event
(`origin = acceptance`). So a plugin whose value is "react to these events" or "run every hour" installs
half-assembled: each member must recreate the same automations from the plugin's README.

A typical case is an operations plugin that ships agent templates for a review agent (hourly, plus
urgent events), a triage agent (one run per fired alert, deciding within about a minute what to do)
and a digest agent (when new reports are pending). Without automation templates each of these is a
manual setup step, and the triage agent's latency forces the whole org's
`automations.coalesceSeconds` down to 1.

The collab plugin avoids the gap because its events are directed at a person (assignment) and the
person's acceptance rule turns them into automations. That fits "work assigned to me"; it does not fit
scheduled work or system events addressed to no one. This design adds the missing piece as a platform
capability rather than having plugins bend acceptance rules.

## 2. Goals, non-goals, anti-goals

**Goals**
1. A plugin can bundle automation templates next to its agent templates, skills and connector templates.
2. A member activates a template for themselves in a few clicks; the kernel creates the agent (from the
   plugin's agent template, or an existing agent the member picks) and the automation.
3. A plugin upgrade that changes a template never changes a member's automation silently.
4. An automation can override the org's coalescing window (bounded by the deployment cap).

**Non-goals**
- Service accounts or org-owned automations (an automation still acts as a member; ruling below).
- Changing what org uploads may contain: automation templates are declarative, so an org-uploaded plugin
  may carry them like skills; the rules for org uploads are otherwise unchanged.
- Auto-activation on install.

**Anti-goals**
- Installing or enabling a plugin creates automations or grants tools by itself.
- A template upgrade widens an automation's grants or changes its prompt or trigger without the member's
  confirmation.
- A template can trigger on another plugin's events.

## 3. Ruling: who activates

Automations act as a member (`AutomationPrincipal` is always a member account). Two shapes were
considered:

| Shape | How | Trade-off |
|---|---|---|
| **A. Member self-service (chosen, 2026-12-18)** | Any member for whom the plugin is on activates a template for themselves; it runs as them | Fits the existing principal model and collab's per-person acceptance; no new identity |
| B. Org admin activates for a chosen member | Admin picks the member the automation runs as | Needs consent rules for acting as someone else; better after service accounts exist |

The agent defaults to a new one created from the plugin's agent template; the member may pick an
existing agent instead (one agent can serve several automations, e.g. a review agent with an hourly and an
event automation).

## 4. Design

### 4.1 Package format

`automations/<name>.json` in the plugin package (the manifest's `automations` field; omitted means scan
`automations/*.json`, like `skills` / `connectors` / `agents`). Each file:

```jsonc
{
  "name": "alert-triage",             // ^[a-z0-9][a-z0-9-]{0,63}$; type name <plugin>:<name>
  "title": { "en": "…", "zh": "…" },
  "description": { "en": "…", "zh": "…" },
  "agent": "ops-triage",                  // an agent template bundled in the same plugin
  "prompt": "…",                          // same limits as AutomationCreateBody.prompt
  "trigger": { "kind": "event", "types": ["alert.fired"], "filter": [] },
  //          or { "kind": "cron", "expr": "7 * * * *" }  (no "once": a template is reusable)
  "mode": "subject",                      // "new" or "subject" ("subject" needs an event trigger)
  "grants": [{ "toolKey": "…", "connector": "ops-bridge" }],
  "unattendedAsk": "fail",                // optional; absent follows the org default
  "coalesceSeconds": 1                    // optional; §4.6
}
```

Rules, checked by `capybara-plugin check`, the packer and the kernel on import (the kernel is the
authority):
- An event trigger's `source` is implied (this plugin); `types` must be a subset of the plugin's
  `permissions.triggers.emit`. Filterable facts are only known at runtime (`TriggerSource.events()`), so filters are
  checked at activation by the existing `checkEventTrigger`, not at import.
- `agent` names an agent template in the same plugin.
- `grants` name tools of this plugin's extension or of a connector template it bundles (by template id);
  nothing else. Network grants (`network:<host>`) are not allowed in templates.
- At most 32 automation templates per plugin.

### 4.2 Import review and catalog

The import review lists each automation template: trigger, mode, prompt, grants and coalescing, and they
are part of the review hash. Automation templates follow the plugin's catalog scope: they are offered in an
org only while the plugin is on there.

### 4.3 Activation

Surface: the automations page gets a "From plugins" list (templates of plugins on in the org), and each
plugin's page shows its templates. "Activate" opens a preview:
- the agent: new from `<plugin>:<agent>` (default; reuses the existing from-template flow: preview hash,
  provenance, `pendingConnectors`) or an existing agent of the member;
- the grants to approve (same grant UI as a hand-made automation);
- the trigger, prompt and coalescing (read-only; editable after activation like any automation).

Confirm runs one `@Transactional()` write: create the agent if new, then the automation through the
existing create path with `origin = 'plugin'` and `templateRef = { plugin, name, version, hash }`; the
next-run scheduling goes through the existing outbox path. A member has at most one active automation per
template (activating again offers to open the existing one).

### 4.4 Upgrades and removal

- A plugin upgrade whose template hash differs marks each automation from it `templateUpdate = 'available'`
  (no other change). The member sees a diff (prompt, trigger, grants, coalescing) and applies or dismisses
  it; grants added by the update are approved in the same step. Nothing is applied automatically.
- A template removed by an upgrade, or the plugin turned off in the org: its automations are paused with
  `pauseReason = 'template_removed'` / `'plugin_off'` and resume only by the member (or, for `plugin_off`,
  when the plugin is turned back on, if they were active before).
- Uninstalling the plugin deletes nothing the member owns; automations stay paused with `plugin_off`.

### 4.5 Data model

One migration on `automations`: `origin` gains `'plugin'`; nullable `template_ref jsonb`, nullable
`template_update text` (`'available'` or null), nullable `coalesce_seconds integer`. The table already has
`org_id` and its RLS policy. Templates are stored on the catalog version row:
`catalog_item_versions.automation_templates jsonb not null default '[]'` (parsed templates with their hashes). No new table.

Event delivery (`events/deliver.ts`, `events/dispatcher.ts` candidates) and the active-automation cap (`store.ts countActive`)
currently consider only `origin = 'person'`; they must include `'plugin'`, otherwise plugin automations never fire and escape the cap.

### 4.6 Per-automation coalescing

`coalesce_seconds` (1 to the deployment cap) overrides the org's `automations.coalesceSeconds` for that
automation; null keeps the org value. The dispatcher's delivery job uses
`min(automation ?? org, automations.coalesceSecondsCap)`. Exposed in `AutomationCreateBody` /
`AutomationUpdateBody` and the automation editor; templates may set it.

## 5. SDK and API

- `@capybara-hq/plugin-sdk`: `AutomationTemplate` type and parser (next to `agent-template.ts`), manifest
  field `automations`; public API report regenerated with a changeset.
- Kernel API: `GET /automations/templates` (offered templates), `POST /automations/templates/preview`,
  `POST /automations/templates/activate`, `POST /automations/:id/template-update` (apply / dismiss).

## 6. Testing

Integration tests (one app per file): import rejects a template with an undeclared event type, a foreign
agent, or a foreign tool; activation creates agent + automation with provenance in one transaction;
upgrade marks `available` without changing the automation; apply with added grants requires approval;
plugin off pauses and on resumes; per-automation coalescing changes the delivery job's due time.
Unit tests for the parser and the coalescing bound.

## AGENTS.md rules touched

- Multi-replica discipline: activation and template-update writes are `@Transactional()`; scheduling uses
  the existing outbox path; no process-memory state; `automations` queries stay under the org scope.
- Migrations: one plain SQL file adding nullable columns and an enum value to `automations`, which
  already ships its RLS policy.
- Plugins and the catalog: templates are declarative, verified with the package, part of the import
  review hash; installs ask nothing (activation is a separate member action).
- Extensions: an automation template grants only tools of its own plugin; the revision grant model is
  unchanged.
- Public API reports: SDK change regenerates the report with a changeset.
- Language: English docs and code; UI strings via i18n (zh, en).
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.

## 7. Left to the builder

- Exact UI layout of "From plugins" and the diff view (design components only).
- Whether `template_update` is a column or derived from `template_ref.hash` versus the catalog on read.
- Error codes for refused activations.
