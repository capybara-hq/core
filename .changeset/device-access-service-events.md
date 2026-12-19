---
"@capybara-hq/kernel": patch
---

An isolated conversation target provider can now register `ctx.deviceAccess.onServiceEvent`
during setup. The existing delivery job runs each event on a worker lane and waits for the
child's handler. The handler's conversation writes reach only the device owner's conversations
on that device, and each write names its conversation. Only a resolved handler advances the
delivered sequence, and a revoked grant refuses the event before the child runs.
