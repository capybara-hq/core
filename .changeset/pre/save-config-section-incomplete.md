---
"@capybara-hq/kernel": patch
---

A deployment config save or an org copy save no longer fails on fields that were already missing before it, at paths it did not touch (one capability section saved while another is incomplete): the save is stored and the extension stays pending configuration, or the org needs configuration, until they are given. A new org copy may be saved without the secrets the platform holds. A save never makes a config that loads unloadable, invalid values that are sent still fail, and an org whose effective config is incomplete still gets no call. A refinement over an incomplete object is checked once the object is complete.
