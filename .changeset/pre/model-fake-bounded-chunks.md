---
"@capybara-hq/plugin-model-fake": patch
---

A standard text reply (`echo:`, `You said: …`, `Tool result: …`, `Summary: …`, suggestions) now streams in at most 256 chunks: replies up to 1024 characters keep 4-character chunks 2 ms apart, longer ones grow their chunks instead of their chunk count, so echoing a long payload no longer takes tens of seconds of timer delays on a busy machine.
