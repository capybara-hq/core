---
"@capybara-hq/kernel": minor
---

E2B: `device-e2b` registers the kernel-brokered `{ transport: "e2b", declarations }` provider. Its
`apiKey` is brokered only for the reviewed config shape. Every E2B request goes through one
kernel-owned endpoint, pinned to each route's endpoint digest and sent under `device-e2b`'s
standing private-endpoint decision. The inventory sweep and the retire probe now send through it,
and a route whose endpoint changed is reported as `e2b_inventory_unavailable{reason="endpoint"}`.
