---
"@capybara-hq/testing": patch
---

Scale secondaries reach host 1's PostgreSQL and Valkey directly at its private address
(`CAPYBARA_SCALE_SERVICE_ADDRESS`), no longer through an SSH forward, which added about 40 ms per
statement. Valkey speaks TLS only with the run's CA; the replica processes alone trust that CA,
through their own `NODE_EXTRA_CA_CERTS`. `setup.sh scale-agent` drops `--forward-user` and refuses
`NODE_EXTRA_CA_CERTS` in the agent environment.
