---
"@capybara-hq/kernel": patch
---

Isolated extensions: stream reads (`net.read`, `storage.read`, `models.read`) of all principals
hold at most half of an extension's brokered callbacks per replica, and one principal at most half
of that; a read over either waits (refused as `read_quota` past its wait), and a principal's
waiting reads never hold up its other callbacks (#1519).
