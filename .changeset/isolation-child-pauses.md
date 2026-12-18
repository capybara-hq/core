---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Isolation diagnostics: a traced isolated invocation asks its child for the longest event-loop
stall and the GC pause time while it ran, carried in the existing invoke reply (no extra frame)
and published on `capybara.isolation.childPause`; the child samples only while traced
invocations run. The isolation load harness records it per call as `kernelTiming.childPause`
(#1519).
