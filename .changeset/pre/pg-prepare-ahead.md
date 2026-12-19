---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

The isolated PostgreSQL multiplexer prepares a backend ahead: a clean release by a connection
whose invocation is live, with no borrow waiting, runs the full prelude (`DISCARD ALL` and the
lease's org scope) at once, so that connection's next transaction starts without the prelude's
round trip on its path. The backend is marked for that one connection and lease; any other
borrower, and the connection once it or its lease ended, gets the prelude again. Borrow traces
say whether a borrow was prepared ahead or prepared one, and the isolation load harness reports
the preludes per call.
