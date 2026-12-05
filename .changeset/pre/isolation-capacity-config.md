---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": minor
"@capybara-hq/testing": minor
---

Isolated extension capacity is now configurable through `extensionHost.capacity`: a `preset`
(`dev`, `standard`, `large`; `standard` keeps today's limits) with every limit overridable, and
invalid values falling back to the preset. The isolated host exports its metrics
(`capybara.isolation.*`: queue time, call overhead, lanes, utilization, lane starts, cold waits,
rejections, streams, grant epoch lag) with per-org labels only for the largest orgs
(`metrics.orgLabelMinMembers`, `metrics.orgLabelMaxOrgs`), and each replica flushes usage counters
per org, plugin and hour into `extension_usage` every 10 s. The isolation-load harness reads its
queue, saturation, lane start, cold-wait and rejection figures from these metrics and takes
`--capacity`.
