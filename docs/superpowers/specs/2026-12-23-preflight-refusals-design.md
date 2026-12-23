# Serving preflight refusal diagnostics

Run 50998160601 recorded a single cold connector overload and one host preflight rejection.
The regular run had no steady call trace. The aggregate cannot identify the blocker or prove a
timeout. Keep the zero-failure gate and all admission behavior intact.

Keep the last blocker (org or principal) and the decision (full waiter queue or timeout,
including exhausted deadlines) on the internal rejection. Record both on the existing rejection
counter. Neither value names a caller. The load report differences cumulative counters within
each replica and window and shows joint counts. Missing or invalid dimensions become unknown.
Check every in-window frame chronologically by the full label set before grouping. A decrease
or disappearance after first observation makes the breakdown incomplete even if the counter
recovers. A series first seen after the baseline starts from zero. Never attribute a count to a call.

The traced connector table covers only traced rows. Its admitted preflight includes acquisition
and work through release. Exact wait and hold timing, policy caching and changes to capacity are
outside this phase.

## AGENTS.md rules touched

- Preserve isolated extension admission, grants and fail-closed behavior. Keep diagnostics local
  to the existing observer. No public error or SDK changes.
- Use deterministic unit tests with synthetic counters and controlled deadlines. No fixed sleeps.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
