---
"@capybara-hq/plugin-sdk": minor
---

`machineWriteRootRefusal` returns the new `MachineWriteRootRefusal` value `home` for the home directory itself: a directory beneath it may be a write root, the home never is. The exec result parser drops a malformed `dropped` or `conflicts` path instead of failing the result, keeps the counts as reported (never below the paths listed), clips `mergeError` to 4096 characters and treats an empty one as absent.
