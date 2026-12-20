---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

The Docker production transport serves profile v2 and its lifecycle and file methods
(core#2312 C4a). Names are deterministic (`cap-device-<device>` volumes `-ws`, `-skills` and
`-state`, the container `cap-device-<device>-g<generation>`). The container runs `/opt/cap/init` as
root with `Init`, a read-only root, every capability dropped, private namespaces, a root `/run/cap`
tmpfs, the state volume at `/var/lib/capybara`, and a seccomp profile sent inline: the Docker
default without `ptrace`, `process_vm_readv` and `process_vm_writev`, pinned by its SHA-256. Every
profile constant is checked by inspect before the start. The agent is reached only by short
attached execs of `/opt/cap/supervisor` as root, one v2 frame each; create and resume run `settle`,
`harden` and `version` against the pinned agent digest before any work. The guard and the
sandbox-proxy ACL admit exactly that `SecurityOpt` and that exec, and device-docker's declarations
are the transport's.

While a pinned image is missing the route still sends the stop path (inspect, unpause, stop, kill
and remove) of the dispatch's own device. A started instance whose `settle`, `harden` or `version`
refuses is removed in the same dispatch. The inspect also fails closed on any HostConfig field
outside the profile that is not at Docker's default, on missing masked or read-only paths, on an
AppArmor profile other than the default and on foreign labels. The guard holds each image to its
exact profile: sandbox mounts only at `/workspace`, `/skills` (read-only) and `/var/lib/capybara`,
tmpfs only at `/tmp` and `/run/cap`, user `0`, `PidsLimit` 1024 and no swap; the egress proxy
mount-free as user `1000` with fixed limits. runsc counts as registered only with `--oci-seccomp`,
without which gVisor ignores the seccomp profile.

A create whose instance was never recorded owes its destroy: the next create on the same files
destroys the name first, for every provider, and the every-minute sandbox sweep destroys it by
name once its `creating` row on a ready file system is two minutes old (twice the create deadline, in database time). New platform-only settings `sandbox.limits.maxCpu`
(64) and `sandbox.limits.maxMemoryMb` (262144) bound `sandbox.limits.cpu` / `memoryMb` and every
organization's override, refused at save time; Compose passes the same values to the
device-engine guard (`DEVICE_ENGINE_MAX_CPUS`, `DEVICE_ENGINE_MAX_MEMORY_MB`, from
`CAPYBARA_SANDBOX_MAX_CPUS` and `CAPYBARA_SANDBOX_MAX_MEMORY_MB`), which refuses a larger instance.
