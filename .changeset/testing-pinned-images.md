---
"@capybara-hq/testing": patch
---

The test PostgreSQL and Valkey containers run the same pinned images as the compose files
(`pgvector/pgvector:1.0.0-pg17` and `valkey/valkey:8.1.13`, each by digest) instead of the floating
`pg17` and `8` tags. `TEST_VALKEY_IMAGE` is exported beside `TEST_PG_IMAGE`.
