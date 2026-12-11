---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

The extension Engine guard sizes itself from its node: a sandbox memory budget (50% of the
Engine's memory by default), `maxSandboxes` from that budget, and concurrent launches from the CPU
count, each overridable in the guard's environment (`EXTENSION_ENGINE_SANDBOX_BUDGET` and others;
see "Engine guard capacity" in `docs/deploy/README.md`). Sandboxes get the resources of their lane
class (`stream` 384 MiB / 1 CPU; `standard` and `control` unchanged), each live kernel process is
guaranteed a share of the node, and a launch that finds no free slot waits up to 5 s, demand before
prewarm, instead of being refused, so two replicas warming up together no longer fail cold calls.
Capacity refusals name their `kind` (`launches`, `sandboxes`, `budget`; `vaults` is now
`sandboxes`). Kernels report the node's sandbox memory (`capybara_isolation_node_sandbox_bytes`)
and skip scale-up lane starts while the node has no room.
