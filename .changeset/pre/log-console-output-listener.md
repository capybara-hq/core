---
"@capybara-hq/kernel": patch
---

Attach at most one `error` listener per console output stream in `createLogger`, tracked across
module reloads on a process-wide WeakMap, so repeated logger creation on a shared stdout socket
no longer leaks listeners or triggers `MaxListenersExceededWarning` (#2082).
