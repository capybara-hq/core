---
"@capybara-hq/kernel": patch
---

Keep isolated extensions running when a Blob or multipart upload exceeds the request limit. Other calls on the same lane can finish normally.
