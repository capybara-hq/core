# Connector configuration polish

Core issue #814 follows the plugin pages redesign. An extension's Configure button should open its
sheet once in both extension tables. A connector template's endpoint editor should identify fields
by their titles. An end-to-end test should exercise the pending configuration state with real org
roles and the transition to ready.

## Design

Mark the Configure buttons in the org and super admin extension tables with the table's existing
cell-action attribute. The button keeps its native keyboard behavior. Clicks and keyboard activation
on the row itself continue to open the sheet through the table.

Project endpoint schema titles onto the existing org catalog template response as optional
`editableEndpointTitles`, keyed only by paths the template already lists in `editableEndpoint`.
Resolve the connector schema using the same registry lookup as template validation. Reuse the schema
path rules for nested fields. Read titles from the resolved field, including metadata on its outer
wrapper. Where alternative schemas provide conflicting titles, omit the title and use the web
fallback. The view receives strings only and can render an older response without the new field.
Do not alter the underlying plugin manifest, editable paths, or stored values.

Prefer a schema title in the editor. Use localized labels for standard URL fields and dynamic
header names when metadata is absent. For a custom untitled field, use its leaf name with common
separators converted to spaces.

Exercise the real needs_config → configure → ready path in Playwright, with existing fake
connector and org fixtures where possible. A member sees the pending state without the
configuration action. An org admin enters the required settings and saves, then sees Ready. Keep
test data scoped to the test and use observable state for waits.

## AGENTS.md rules touched

- Web UI uses design components and both locale dictionaries.
- Org catalog detail retains its existing visibility and editable path gates.
- Tests use role-scoped fixtures, with no fixed sleeps.
- Published kernel and web changes receive a changeset.
