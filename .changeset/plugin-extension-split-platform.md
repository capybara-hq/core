---
"@capybara-hq/capybara": patch
---

The super admin's extension page names its plugin package in the path (平台 / 插件 / package /
扩展) with an 扩展 badge, and moves 清空配置, 卸载扩展 and "uninstall and delete data" into the
head's ⋯ menu (卸载扩展 stays disabled with its reason while the extension runs). Its 运行状态 drops
升级 and shows how the extension runs (isolated or full access), its plugin package, a line when the
package has a newer version (linking to the package's 版本 tab) and that the version follows the
package; 扩展详情 says which version's grant it runs under and links to the package's 权限 tab.
Every org's directory sync (各组织的同步) now sits on the extension page after 通讯录 for every
directory extension; the plugin package page's 范围 tab no longer shows directory columns, and its
facts no longer carry a 权限 row (the 权限 tab holds the permissions).
