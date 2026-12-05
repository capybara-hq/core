---
"@capybara-hq/web": patch
"@capybara-hq/design": patch
"@capybara-hq/kernel": patch
---

From 600 up the search on every page with tabs leads the filter row under the description, left-aligned, and the tabs stand alone on their row with the divider across the whole content column (option A, #54 acceptance; it replaces the search at the tabs row's right end). The plugins page drops its pointer to 组织设置 → 外观, and 文件预览 moves to 组织设置 → 外观 as its own section: org admins reorder and switch previewers there, members read the order. Members may now read the org's file previewer order (`GET /api/v1/orgs/:orgId/file-previewers` and the Platform `extensions.previewers` need `ui.use`); changing it stays with org admins.
