---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

The isolation load harness judges its latency rows (warm and cold p95 / p99, model first delta,
lane start) against an expectation computed on the run host instead of fixed milliseconds
(#1519): it calibrates the host (chain, lane start, CPU and `path` probes), writes the
expectation and its SHA-256 before the isolated arm, marks a saturated window invalid (which ends
a capacity ramp), and reports a "Hardware-derived expectations" section. The fixed figures stay
as 4 vCPU reference values. For the harness only, the kernel exports the RPC frame coding, the
sandbox start and RPC peer (the lane start probe goes through the guard), the path benchmarks
of each platform component (`openPathBenches`), `EffectiveConfigs` (the harness resolves a
call's config as the tool pipeline does), and diagnostics channels for a traced call's path
stages (with the thread's schedstat wait) and its own kernel PostgreSQL round trips; they
publish nothing without a subscriber and a call id; a kernel round trip is attributed to the
call that issued it whatever context checked its client out, and a traced borrow counts its round
trips. The isolation stack's readiness waits fail at once when a container exits, with its exit
code and last log lines, and the files it hands to containers are made readable whatever the
umask. A failed isolated `initialize` carries the child's reason as the error's detail (never in
the error itself), so a lane that cannot start says why.
