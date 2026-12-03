---
"@capybara-hq/kernel": patch
---

Apply the same organization visibility rules to the plugin catalog, icons, and setup guides. Check client assets and client listings against the same extension enablement query.

Store organization extension switches separately from configuration. A catalog extension follows its bundle unless the organization explicitly stops it, and platform scope changes preserve that choice. The upgrade requires a maintenance window as described in the upgrade guide.

Evaluate declared plugin dependencies from the selected catalog versions. A valid enabled root keeps its dependencies usable before setup effects settle.
