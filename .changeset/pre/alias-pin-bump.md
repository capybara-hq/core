---
"@capybara-hq/capybara": patch
"@capybara-hq/kernel": patch
---

The bootstrap pins move to the official plugins that declare their `net.privateEndpoints` alias
(plugins commit 10aec5c6b): object-store-s3 0.1.0-rc.16 (`object-store`), anthropic 0.1.0-rc.17,
openai 0.1.0-rc.19, openai-compatible 0.1.0-rc.20, ark 0.1.0-rc.19, bailian 0.1.0-rc.20 and
deepseek 0.1.0-rc.18 (`llm-gateway`), jina 0.1.0-rc.14 (`web-gateway`), and device-docker
0.1.0-rc.39 (no change); the Compose sandbox build contexts follow the commit. The Compose
quickstart's bootstrap review preseed is regenerated. On a deployment that already approved the
earlier pins, the batch review changes: approve it with `capybara bootstrap review` and
`capybara bootstrap approve --review-hash <hash>`.
