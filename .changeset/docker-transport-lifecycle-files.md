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
