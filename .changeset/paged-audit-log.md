---
"@capybara-hq/kernel": patch
"@capybara-hq/web": patch
---

Page the audit logs by page number and filter them. `GET /api/v1/admin/audit` and
`GET /api/v1/orgs/:orgId/audit` take `page`, `size` (20, 50, 100) and `asOf` (a snapshot that keeps
pages still while events arrive) instead of `after` / `limit`, filter by `from`, `to`, `actor`,
`action`, `q` (and `orgId` on the platform route), and answer the total (counted up to 10,000), the
events newer than the snapshot and each target's display name. New routes list a log's actors.
The platform and org audit pages get the filter bar and pagination, and DataTable a `paging` prop
(pagination from 600, infinite scroll below).
