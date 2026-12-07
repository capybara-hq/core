---
"@capybara-hq/kernel": patch
---

Isolated extensions whose tools ask to run without approval register again: such a tool gets the
default policy `ask` (logged at info) instead of refusing the plugin, and a refused registration
logs the descriptor and rule. Isolated tool schemas may use a nullable type, exclusive bounds and
`pattern`; the kernel validates their input like a connector tool's and never compiles a pattern.
