---
"@capybara-hq/testing": patch
---

`pidOwningLocalPort` matches the whole connection to the fake platform (local port and the server's port), not the local port number alone: Linux reuses an ephemeral port for connections to different remote endpoints, so another replica's PostgreSQL or Redis socket could be taken for the platform connection.
