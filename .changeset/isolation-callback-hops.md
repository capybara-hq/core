---
"@capybara-hq/kernel": patch
---

A traced isolated call now splits its brokered callbacks on both sides of the pipe (#2307). The
child's frame coding report carries the answered callbacks of the request, summed:
- `preMs`: entry to encode;
- `writeMs`: encode to write;
- `waitMs`: write to the answer's arrival;
- `readMs`: arrival to decode;
- `resumeMs`: decode to the caller's continuation.

The kernel publishes each callback's `callback-read`, `callback-dispatch`, `callback-handle` and
`callback-reply` stages. Transit is then the child's wait minus the kernel's turnaround, with no
clock shared across processes. Diagnostics only: nothing is stamped and no clock is read for an
untraced call, and the harness verdicts ignore the new stages.
