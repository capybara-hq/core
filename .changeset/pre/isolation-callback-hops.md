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

The traced invocation itself is split too. The kernel publishes:
- `invoke-prepare`: from the serving diagnostic's `sendingAt` to the RPC call;
- `invoke-write`: the call to the request's write;
- `reply-read`: the reply's arrival to its decode;
- `reply-resume`: the decode to the RPC caller's continuation;
- `invoke-release`: the invocation's return to the end of its release.

The child's report carries the request's `arrivedAt` with its `readMs`, `decodeMs`, `dispatchMs`
and `handleMs`.
