---
"@capybara-hq/kernel": patch
---

Isolated extension sandboxes: the class CPU limit is now a CFS quota over a 10 ms period
(`CpuPeriod` / `CpuQuota`) instead of Docker's default 100 ms (`NanoCpus`), with the same CPUs.
A lane that spends its quota early pauses for at most the rest of 10 ms, not up to 100 ms; on the
4.3 reference host 4 of 22 warm tail calls ran in a throttled lane (#1519). The isolation host
setup probe now checks the same period.
