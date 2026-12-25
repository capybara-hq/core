---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Plugin WebSocket and upgrade connections, and storage uploads, now try the next checked address when the first one of a host with several addresses does not answer. Before, one unreachable address failed the connection.
