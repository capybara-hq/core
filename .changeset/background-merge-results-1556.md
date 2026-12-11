---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": patch
"@capybara-hq/device": patch
"@capybara-hq/capybara": patch
---

Tell the model what a background command's merge kept (device model #1556).

- SDK: an exited background status (`SandboxExecutionStatus`) and an already-exited stop (`SandboxStopResult`) may carry the merge report an exec result carries (`ExecWriteMerge`: `dropped` / `droppedCount` / `conflicts` / `conflictCount` / `mergeError`). The device protocol's `backgroundStatus` and `backgroundStop` answers accept these fields and validate them as the exec result does, now through the exported `parseExecWriteMerge` (bad paths dropped, counts kept, `mergeError` clipped to `EXEC_MERGE_ERROR_MAX`). Same protocol major (7); a relay must parse with this SDK version or newer, since older parsers refuse the new fields.
- Device: a background command's status and already-exited stop report its overlay merge (Linux: protected paths not kept, paths not merged, a failed merge) instead of keeping it only on the machine.
- Kernel: the merge report is logged with the task's finish (`background_task_finished.merge`); the completion notice ends with the same notes a `Bash` result ends with, and `TaskOutput` and `TaskStop` show them for an ended task. Rendered from the log: no `DriftReason`.
