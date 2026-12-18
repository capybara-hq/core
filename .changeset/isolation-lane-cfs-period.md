---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Isolated extension sandboxes: the class CPU limit is now a CFS quota over a 10 ms period
(`CpuPeriod` / `CpuQuota`) instead of Docker's default 100 ms (`NanoCpus`), with the same CPUs.
A lane that spends its quota early pauses for at most the rest of 10 ms, not up to 100 ms; on the
4.3 reference host 4 of 22 warm tail calls ran in a throttled lane (#1519). Lane pressure now
counts throttled time per elapsed time (sandbox CPU line `capybara-cpu-v2`), which means the same
at any period: a lane opens another at 2.5% of its time throttled, recalibrated from 5% of 100 ms
periods, and the isolation-load placement check uses the same limit. The isolation host setup
probe checks the 10 ms period, also across a systemd daemon-reload; on systemd before 242 (RHEL 8),
which cannot keep it, it warns and accepts the 100 ms fallback, still checking the quota.
