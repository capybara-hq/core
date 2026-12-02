---
"@capybara-hq/web": patch
---

Conversation threads stay in time order: a reveal (invitation link, initial password), a handoff
card or an output card made mid-run now ends the process block where it was made, so the steps
after it open a new block below it instead of piling up above it. Development builds warn when the
thread is drawn out of log order.
