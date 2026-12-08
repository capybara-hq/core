---
"@capybara-hq/plugin-sdk": patch
---

Identity policies accept collision-resistant claim names: an absolute `https` URI with a lower-case
DNS host and plain path segments (no port, user, query or fragment), such as Slack's
`https://slack.com/team_id`. Simple claim names are unchanged.
