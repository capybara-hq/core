---
"@capybara-hq/plugin-tools": patch
"@capybara-hq/design": patch
---

Lazy-load `capybara-plugin` command modules so `--help` and light commands do not import the kernel on startup, and avoid extra AST allocations in the shared source scanner. Collapse `Dither` squares into one SVG `<path>` per side and skip building compact `Select` sheet groups while closed.
