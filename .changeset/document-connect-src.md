---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Web pages connect only to the web origin (`connect-src 'self'`). **If browsers reach your object store on another origin** (for example an S3 endpoint), set `CAPYBARA_WEB_OBJECT_STORE_DIRECT_ORIGIN` on the web service to that origin (Helm: `web.objectStore.directOrigin`), or uploads and file previews fail. Docker Compose and personal deployments need no change. Client extensions can no longer call external services from the browser and must do so in their server code.
