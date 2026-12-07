---
"@capybara-hq/capybara": patch
"@capybara-hq/kernel": patch
---

Every extension is configured on its own page (`/admin/plugins/extensions/<name>`,
`/plugins/extensions/<name>`), whatever plugin ships it: the plugin pages lose their 扩展 tab, and
an old `?tab=extension` link goes on to the extension page with its query and hash. The platform
plugin page's tabs are 组件 · 权限 · 版本 · 范围 (the new 权限 tab shows where the version runs, its
declared permissions and each version's approval; `?tab=orgs` reads as 范围). On an extension page
a setup guide that names a capability sits in that capability's section, after its fields, and
every other field is in one section named 配置 on both levels (共用设置 is gone). The platform
plugin update's result names the plugin, and the Platform tool's handoff for a revision waiting
for consent opens the extension page.
