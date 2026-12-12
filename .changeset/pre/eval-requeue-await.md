---
"@capybara-hq/kernel": patch
---

An eval case stopped by shutdown no longer leaves an unhandled `WaitingError` rejection: the worker awaits the requeue inside its `try`, instead of returning the promise while its `finally` releases the org quota slot.
