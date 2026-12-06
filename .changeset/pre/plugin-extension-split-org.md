---
"@capybara-hq/capybara": patch
---

Members can open a plugin's page (`/plugins/<id>`) and its extension's page
(`/plugins/extensions/<name>`) read-only: the states, the components, the capabilities and, for a
channel, their own connections and the way to connect their own agent while the organization
allows it; no switch, configuration or permissions, and no read of an org admin's route. Members
read both pages on a phone too; they stay desktop-only for org admins. The org
plugin page has the tabs 概览 · 组件 · 权限 (org admins: the declared permissions and the
platform's approval) · 版本 (the organization's own upload); 概览 is 插件状态 with a link to the
extension page, 详情, this organization's installs and connectors. The org extension page's path
goes through its package, and its 扩展详情 links to the package (an org admin: the grant it runs
under and the package's 权限 tab).
