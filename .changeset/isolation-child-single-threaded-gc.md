---
"@capybara-hq/capybara": patch
---

The extension sandbox starts its worker with a single-threaded garbage collector, so a collection
no longer spends a lane's whole CPU quota at once and stalls the worker's event loop.
