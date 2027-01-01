---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Wait up to ten minutes for an offline computer when sending a follow-up in a local
conversation. Let the owner cancel individual waiting messages from any signed-in device.
Keep the normal retry policy while online. Waiting for a stop reply alone does not
start the offline deadline. Never resend a message with an uncertain outcome. Refresh delivery results when the event stream is disconnected.

Show local stops beside their own messages when the turn ID is present. Without a turn ID,
keep the stop in log order and mark running tools as cancelled. Do not suggest resending.
Keep later tools in place when an earlier stop arrives late. Stop their timers and mark
the affected blocks as stopped if the conversation goes idle or ends before the tools finish.
Stop a running local turn before delivering queued messages, even when the send worker
has yet to pick them up. If startup fails, report waiting messages as undelivered.
Give the previous process tree a brief chance to finish closing before sending a queued
follow-up after a stop. Recheck a closing service for up to one second without spending
delivery attempts.
Retry a pending stop on reconnect and show its status to the owner. A stop reply can
release messages without reporting that the previous turn stopped. Apply migrations 0326 and 0327 and upgrade workers first.

During a rolling update, older workers still follow their original delivery and retry policy.
Stop-before-send ordering and offline deadlines are only guaranteed after all workers have
upgraded. Older replicas reject org erasure batches against the new schema. Resume erasure
with upgraded replicas. Refresh older browser tabs to see
waiting messages and their results.
