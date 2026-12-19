---
"@capybara-hq/kernel": patch
---

An isolated model stream is now traced under the load harness's diagnostic call id (#1519). The
model lane captures the id at invocation and passes it to the lane call, so a traced stream
publishes its preflight, grant-check, policy-read and admission stages. The kernel's frame coding
stamps are published too, and the child reports its own frame coding with the first-record time
(`firstDataMs`). Before, model streams carried no stages and no child frame coding report, so the
first-delta row had no T_c. Diagnostics only: an untraced call reads no clock and the stream
behaves exactly as before.
