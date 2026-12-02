---
"@capybara-hq/kernel": patch
"@capybara-hq/web": patch
"@capybara-hq/capybara": patch
---

A plugin version pinned in the bootstrap manifests is the super admin's consent to its permissions:
the preinstalled plugins of a fresh deployment no longer wait in 待确认 or the platform inbox, and
existing deployments' items of that kind clear on upgrade. A version off the pin that asks for more
still waits for confirmation. The admin plugin list labels bootstrap installs 部署预装 / Preinstalled
instead of 手动安装.
