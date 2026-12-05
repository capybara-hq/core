---
"@capybara-hq/kernel": minor
"@capybara-hq/testing": patch
---

The isolated tier's PostgreSQL gate authenticates upstream for the child, so a sandboxed
extension never holds a database password. The child proves itself to its lane's gate with a
single-use token the kernel issues over the private RPC (`gate.token`, only during a live call);
the gate logs in by SCRAM-SHA-256 with the login's sealed password, verifies the server's
signature, and refuses trust, cleartext, MD5 and other methods. `initialize` and the child's
endpoint carry no password. A promoted password reaches the gate through the
`extension-db-login-changed` hint (open sessions finish); a refused password re-reads the current
then the pending one once. Split mode no longer refuses isolated extensions (`isolated_auth` is
gone).
`startPostgresContainer({ socketDir })` initializes local socket logins with SCRAM-SHA-256, so
the isolation-load harness's isolated arm runs again through the gate.
