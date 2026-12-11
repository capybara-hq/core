---
"@capybara-hq/plugin-sdk": minor
---

Device protocol 7 additions: a `settings` request (`DeviceSettings`, `DeviceKeepAwake`, `DEVICE_KEEP_AWAKE_MODES`) the kernel sends after the hello and on change; the exec result parser reads `dropped` / `droppedCount` / `conflicts` / `conflictCount` / `mergeError` (`EXEC_DROPPED_MAX`); `MachineConsent.epoch` (`MACHINE_CONSENT_EPOCH_RE`) and the revision bound `MACHINE_CONSENT_MAX_REVISION`; the terminal close code `DEVICE_CLOSE_PROVIDER_OFF`. `DEVICE_DEFAULT_STATE_PATH` is now `~/.capybara/device`, with `DEVICE_WORKSPACES_PATH` (`~/.capybara/workspace`) beside it; `machineWriteRootRefusal` takes `opts.ownFreeRoot` and refuses everything else under `~/.capybara`. Removed: the `outside-reach` project refusal.
