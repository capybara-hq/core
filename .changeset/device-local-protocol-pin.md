---
"@capybara-hq/capybara": patch
---

Upgrade the kernel, device program, `device-local` and any installed `local-agents` daemon together during the protocol 10 maintenance window. [#2065](https://github.com/capybara-hq/core/pull/2065) requires the same `modeDigest` admission contract throughout. Drain protocol 9 work and host services before switching. Keep admissions closed until the isolated rehearsal and independent review pass and all organizations have zero remaining old grants and directories.

[Marketplace revision 0b0eb7c](https://github.com/capybara-hq/plugins/commit/0b0eb7c94d73924f400e6e09df9131827b4c2e2f) supplies both packages. Bootstrap preinstalls only `device-local` of this pair. Where `local-agents` is installed, a super admin must review the new revision again and the owner must approve the new service files again on each device.

- `@capybara-hq/plugin-device-local@0.1.0-rc.32` — `sha512-4bRS5cqrgXKiJy9XDRbrprVko/SN/or99oBZs0Vkf9jE3azVGACcghFpZzQVB0+LV1XcazO6t/vwhQfFlvNr1Q==`
- `@capybara-hq/plugin-local-agents@0.1.0-rc.11` — `sha512-gdQB0ZLv1Y5Bs4I/e9H/50c0JRRZuZWlxNxTrfjXT3eDXZP7esbH12x7V15cswJ3X6fE8tBD45ke6r6zfkfGeg==`
