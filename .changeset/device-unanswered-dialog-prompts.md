---
"@capybara-hq/device": patch
---

A consent dialog nobody answers in time now queues the same question for `capybara-device prompts`,
so the owner can answer it over ssh (the request is still refused `timeout`, naming the prompt id).
One prompt waits per service: a newer question (other files) replaces the older one. New
`capybara-device outside-sandbox status|on|off|never` answers the outside-sandbox question ahead of
time from a terminal (`on` shows what it lets through and asks to confirm, or takes `--yes`).
