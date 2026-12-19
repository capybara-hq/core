---
"@capybara-hq/kernel": patch
---

The device-engine guard decides the container create body itself: only the profile's keys and
values are admitted, `SecurityOpt` is exactly `no-new-privileges`, `CapDrop: ["ALL"]`, a read-only
root and `Init` are required, the runtime follows the mode, a device mounts only its own volumes,
and creates and pulls must name a pinned image in both modes. Volume creates use the local driver
or the configured `DEVICE_ENGINE_VOLUME_DRIVER` (size only), and exec creates have an allowlist.
