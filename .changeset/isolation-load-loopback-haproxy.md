---
"@capybara-hq/testing": patch
---

isolation-load: HAProxy runs on the host's network on 127.0.0.1 only and reaches the guard on loopback, so no harness traffic crosses a bridge (a Docker host's FORWARD chain with br_netfilter and a DROP policy dropped it). `startEngineProxy` takes `loopbackPort`.
