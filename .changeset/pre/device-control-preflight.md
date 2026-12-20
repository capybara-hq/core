---
"@capybara-hq/kernel": patch
---

Reserve bounded preflight capacity per revision for isolated device controls so that ordinary
calls cannot prevent a kill or service stop from reaching the device.
