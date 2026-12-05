---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Remove the pre-rc.167 upgrade tails of the conversation event organization backfill: the
migrate guard before 0219, the erasure checks for events without an organization, and the
retention purge's join for the old event shape. Migration 0220 made `org_id` required.
Also remove the 0210 history export script and the pre-release cleanup notes; every
deployment is past them.
