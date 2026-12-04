---
"@capybara-hq/kernel": patch
"@capybara-hq/web": patch
"@capybara-hq/design": patch
---

Page the remaining admin and org tables by number. The platform accounts, agents, connectors and
orgs routes, the org's members, invitations, automations, trajectories, an eval set's runs, an eval
run's results and the security page's tools take `page` and `size` (20, 50, 100) instead of
`after` / `limit` and answer the total (counted up to 10,000); trajectories and an eval set's runs
also take `asOf` (a snapshot that keeps pages still while rows arrive) and answer the rows newer than
it. The admin orgs and members routes take `q` (empty or blank: no search). Pickers and name
lookups read new compact whole lists instead: `GET /orgs/:orgId/members/directory`,
`GET /admin/orgs/directory` and `GET /orgs/:orgId/automations/next-runs`. The pages draw pagination from 600 and infinite
scroll below, keep the page and size in the address, and put the admin agents, connectors and
trajectories filters in the shared filter row. DataTable no longer takes
the load-more props: a table pages with `paging`.
