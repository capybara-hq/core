---
"@capybara-hq/web": patch
"@capybara-hq/design": patch
---

The Extension tab of an extension is split by capability (acceptance item #46): 运行状态 (the switch, state, `n / n 正常` replicas in a list open only on trouble, upgrade, uninstall and 清空配置), one section per capability with its own fields and save (渠道 with the connections across orgs, 登录 with the login switch and settings, 通讯录 with the platform defaults and the orgs needing attention), 共用设置 and 扩展详情. The org tab shows this org's connections, a read-only login line and its directory sync with 立即同步; the org copy is drawn per section. A login method on 部署设置 › 登录方式 opens its 登录 Sheet in place, the plugin's 组织 tab carries each org's directory sync, and a failing channel is one with a last error that is not switched off. The design package adds the jsdom guard `findMixedSections` (one section kind per page or tab).
