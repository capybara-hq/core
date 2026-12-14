# Extension usage by organization

Decision for #1519, 2026-12-13. This defines the approved scope of
[extension permission model task 4.2d](../plans/2026-12-04-extension-permission-model.md)
using [isolation capacity §7](2026-12-04-isolation-capacity-design.md).
The three approved layouts show recorded workload by hour. Saturation is deferred.

## What the numbers mean

A super admin can see which plugins consumed lane time in one organization and inspect
the accompanying activity. Read the existing `extension_usage` table. The isolation
overview continues to report readiness. The separate Usage page keeps its seven-day
run, token and cost report and its provider-supplied observations. Opening this page
never calls an extension.

One displayed row combines the counters for one organization, plugin and UTC hour.
Use the plugin identifier recorded at the time, even if the plugin is now disabled.

| Counter | Response field | Display |
| --- | --- | --- |
| `busy_lane_ms` | `busyLaneSeconds` | Accumulated busy time in seconds, converting milliseconds once |
| `invocations` | `invocations` | Recorded isolated invocations |
| `stream_frames` | `streamFrames` | Recorded stream frames |
| `net_bytes_out`, `net_bytes_in` | `netBytesOut`, `netBytesIn` | Sent and received bytes separately |
| `broker.<family>` | `brokerCallbacks` | Callback counts by family in row detail |

Each replica normally flushes additive increments every ten seconds. Checkpoints book
ongoing work. Retries can change a completed hour and outages or crashes can lose data.
A completed hour describes the clock boundary only. No-org traffic is absent. Metered
in-process network traffic can produce a row without isolated calls.

Show only recorded groups. Never fill an absent hour or plugin with zeros.
The recorder writes only positive increments. Within a recorded group, a missing
scalar counter therefore defaults to zero recorded increments. Show only recorded
callback families. An empty window means no records. A failed read shows an error
with retry. Neither establishes zero usage.

Busy seconds can exceed 3,600 when lanes overlap. The table has no history of available
lane-seconds per organization. Neither the wall clock nor configuration ceilings supply
that denominator. Do not display saturation ratios, thresholds, health verdicts, inferred
rejections or billing figures. Do not redistribute pooled telemetry across organizations.

## Read authority

| Surface | Caller and organization |
| --- | --- |
| `GET /api/v1/admin/overview/extension-usage` | A super admin explicitly supplies exactly one `orgId`. They can select an organization without membership. There is no default or all-org read. |
| Platform `admin.extension-usage` | A super admin subject to the existing private-agent and policy gates. Use only the conversation's `ctx.orgId`. Reject any supplied `orgId`, including the same one. |

Authorize before organization lookup. Unauthenticated HTTP requests get 401. Service
tokens and users without super-admin authority get 403. Reject malformed authorized
queries with 400. An unknown or deleted organization returns `org.not_found` (404).
An existing organization with no records returns 200 and an empty page.

The admin HTTP guard binds platform scope. Narrow to the selected organization at the
authorized entry point before acquiring the read connection. Platform keeps its existing
organization scope. Both paths use the same reader with a mandatory organization
predicate on rows, grouped keys and totals. Preserve forced RLS and isolation even when
RLS enforcement is disabled. Never fall back to a deployment-wide scan.

## Time and paging

The default exclusive end `to` is the beginning of the current UTC hour. At 16:37 UTC
on December 13, the first window runs from December 12 at 16:00 through December 13
at 15:59:59.999 UTC. Compute `from = to - 24 hours` and use `[from, to)`. Previous and
next move exactly 24 hours. Disable next when it would include an incomplete hour.

Require one hour-aligned ISO UTC timestamp ending in `Z` for `to`, no later than the
current hour boundary. Require a positive one-based `page` and `size` of 20, 50 or 100
(default UI selection 20). Reject repeated fields, unknown keys and unsafe offsets.
The operation uses the same input constraints except for the implicit organization.

Return `{ orgId, from, to, page, size, total, items }`. Each item carries `orgId`,
`plugin`, UTC hour start `hour` and the fields above. Serialize times as ISO UTC strings.
Count and page complete groups by descending hour then ascending plugin. Fetch every
counter for those keys in the same read snapshot as the count. Bound database work with
a statement timeout. Reject unsafe integer conversions explicitly. Do not silently round
counts. The window stays fixed across pages. A later request can observe late flushes.

## Approved page

Use the independent first-level entry **Extension usage** (扩展用量) at
`/admin/capacity` beside Usage in the admin settings group. Only super admins see
the entry, prefetch its data or mount its reads. Require an explicit single selection
before reading usage. Keep organization, UTC end, page and size in the URL. Reset to
page one on a filter change. A late response for the old selection must never appear
under the new selection.

Show the measurement limitation beside the title in both locales. The approved Chinese
copy is “这里只显示按小时记录的工作量，无法据此计算饱和率。没有记录不代表用量为零。”
Label the range and hour starts UTC. Keep the current organization and window visible.
Refresh rereads the selection. Preview-only labels and sample values stay out of the UI.

| Width | Layout |
| --- | --- |
| Expanded, 841 px and above | Full sidebar, title and refresh, organization and range controls, paged table. Show hour, plugin, busy seconds, calls, frames and both byte directions when space allows. |
| Medium, 600–840 px | Sidebar rail, wrapping controls and a paged table prioritizing hour, plugin, busy seconds and calls. Show frames when space allows. |
| Compact, below 600 px | Floating back control, title, selected organization with filter sheet, UTC range controls and continuously paged grouped rows. Show plugin, UTC hour and busy seconds. |

Every row opens accessible detail with all fields and callback families. Use the
design system's responsive forms, keyboard access and focus return. Preserve loading,
choose-organization, empty, error and retry states independently.

## AGENTS.md rules touched

- **Kernel and multi-replica discipline.** Explicit injection, shared validated DTOs,
  scoped connections and a read-only snapshot. No new process state, timer or writer.
- **Platform tool.** One mirrored read operation built from the route schema. Preserve
  conversation scope, authorization, policy and parity checks.
- **Web UI, mobile and language.** Design templates and components, query cache,
  matching view and prefetch gates, URL paging, English model text and zh/en UI.
- **Tests and migrations.** Cover both access paths and missing groups. Keep migration
  0238, org erasure, existing counters, test ownership and SDK contracts unchanged.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
