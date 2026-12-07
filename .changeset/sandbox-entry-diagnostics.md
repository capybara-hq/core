---
"@capybara-hq/capybara": patch
---

The extension sandbox names the isolation check that failed, with the sandbox-local values it
observed (for example `memory_limit (memory.max=max memory.swap.max=0)`), and forwards the worker's
stderr (at most 4 KiB) until the worker answers `initialize`, so a start failure summary reaches
the kernel log. Nothing the worker writes after that leaves the sandbox.
