---
"@capybara-hq/kernel": patch
---

A reused unpacked package root is bound to the verified package: every sync reads the package
bytes (checked against the recorded sha256) and reuses the root only when its files equal the
digests derived from them. A root swapped in from another archive with a self-consistent marker
is unpacked again instead of loaded.

Every sync reads the package and derives per-file digests, a reused root included, so starting an
installed extension now needs its package store: while the object store is unreachable, extensions
whose packages it holds no longer start from the local cache (fail closed; running ones keep
serving). A reused root is walked with `lstat`: only the host package links may be links, and a
planted link, FIFO, socket or device makes it unpack again. Unpacked files are read-only (0444).
Extension migrations, and the permission set computed from them, read each SQL file once, check it
against the reviewed digests and use exactly those bytes; a migration file the review does not list
refuses.
