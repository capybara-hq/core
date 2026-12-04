# Admin read-only agent and connector details

Acceptance items #42 and #43. The maintainer selected option A for both pages.

Use the existing centered DetailPage and sibling ContentSections. The title of each section sits
above its content, aligned with the facts. DetailPage owns the vertical gaps. Each long text
section has one CodeBlock, and each empty section uses ContentSection's inline message.

- Agent: show instructions above quick actions and preview long instructions with a disclosure.
  Show skills grouped by organization and agent scope, in that order. The total and disabled
  skill count belong in the section heading. Each group keeps its count visible. Show at most
  eight skill names in total until expanded. Keep the delete confirmation and style its entry as
  a danger action.
- Connector: show the endpoint above the tool table. Show tool name, identifier, status and
  default policy. Search name and identifier and filter by status and policy. Pass the loaded tool
  list to the existing client paging hook. Page, size and filters live in the address. A filter
  change goes to page one. DataTable groups rows and appends pages on compact screens.
- Workspace: agent settings already show one section at a time. A read-only quick-action tab uses
  a panel empty state. Connector facts show the endpoint URL directly. The workspace tool tab
  already searches by name and identifier and groups by capability, and also supports editing.

## AGENTS.md rules touched

Use design components and templates without page styles or size branches. Keep user-facing
strings in English and Chinese. Use DataTable paging and the existing query-cache reads.

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
