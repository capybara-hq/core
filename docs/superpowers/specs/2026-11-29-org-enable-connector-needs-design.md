# Connector needs in the org enable review

[Issue #813](https://github.com/capybara-hq/core/issues/813) follows the plugin pages redesign.
An org admin reviewing a plugin before enabling it needs to see the connectors its agent templates
refer to. The connectors page also needs to avoid offering creation for a built-in template whose
plugin has no org installation record.

## Org enable review

Extend the existing org catalog detail with an optional `agentConnectorNeeds` map keyed by the
paths already returned in `agents`. Read the selected version's agent templates through
`readCatalogAgentTemplates` after the existing catalog visibility check. For each connector
reference, expose either a template reference (`template`) or a described need (`label` and,
when available, the parsed URL host). Include the port in the host when the endpoint specifies
one. Expose only these display fields. A template with no needs has no map entry.

In the org enable review, show these needs through the existing agent template rows in
`PluginContents`. Use the localized display name for this plugin's template and the reference
for another plugin's template. A described need shows its label and host when available.
Reuse the platform review's template-reference resolution. The existing org plugin detail also
uses the same projection, and older catalog responses render the agent template rows without
needs until the kernel serves the field. The review remains informational and the enable
operation continues to take no configuration input.

The existing catalog response already authorizes the selected plugin version, including when it
is visible but off. Extending that response gives the review the same visibility and query-cache
lifecycle as the rest of the plugin's contents. A new review route would duplicate version,
visibility, and permission logic. Reading the org's enabled components alone would miss the
templates this review is meant to describe.

## Built-in connector templates

Keep the built-in lifecycle and use the existing `OrgComponent.locked` state to suppress the
Create connector action for a built-in template with no connector. In that case, the card shows
a localized unavailable state so the viewer has a clear explanation. Existing connectors still
use the ordinary connector cards. Unlocked templates keep their existing create action,
including when an admin explicitly recreates a connector they deleted.

Supporting creation from a built-in plugin would also require defining ownership, upgrade, and
removal behavior without an org installation record. Issue #813 allows hiding the action, which
resolves the false success within the existing lifecycle.

## Verification

- Catalog integration coverage for a visible but switched-off package, local and external
  references, and a described need whose URL includes a path and query. Verify the response
  serializes only the label and host for the described need.
- Web coverage for localized template names, external references, and older responses without
  the new field.
- Connectors page coverage for a locked template without a connector and an unlocked template
  that still offers creation.

## AGENTS.md rules touched

- Catalog visibility and org scoping apply before reading a package from storage.
- The org enable review uses the existing HTTP endpoint and TanStack Query. The route input and
  Platform operation authorization are unchanged.
- Web content uses existing design components and bilingual UI strings.
- Use the catalog, connector, kernel API, and web UI skills for the implementation.
