---
"@capybara-hq/device": patch
---

On macOS, a process that exits while the process table is being read no longer hides a child it
forked during that read: command completion, recovery and host stops stay pending until a later
scan proves the tree gone, while unrelated exits never block them. Host service exit scans run in a
child process with a timeout and cancellation, so the device keeps answering requests while one
runs; a failed or cancelled scan leaves the stop owed.
