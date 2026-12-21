# PS0 native amd64 proof

This PR-only experiment checks the [personal storage design](../../../docs/superpowers/specs/2026-12-21-personal-storage-service-design.md).
Run `bash docker/test/ps0/prove.sh` from a committed checkout on a disposable Linux x86-64
runner with a local Docker Engine, Node 24.24.0 and the repository's pnpm version. The script
exports HEAD to a temporary directory. It needs anonymous access to npm and Docker Hub.
For controller tests without Docker use `python3 -B -m unittest discover -s docker/test/ps0`.

The image references pin the linux/amd64 child manifests of the Node 24.24.0 compiler
and the kernel Dockerfile's 24.22.1 runtime. The archive must match both bootstrap.json and
the reviewed rc.18 hashes. Only the restricted worker imports the provider. Its broker returns
synthetic progress without S3 credentials or storage traffic.

The single-slot test first rejects a nonzero swap allowance. PID 1 checks the real resource
limits before accepting work. It retains the Unix socket and passes three pipes to the child.
Landlock applies before exec. The native addon applies seccomp to all threads before import.
The driver tests normal retirement (`r`), watchdog expiry (`s`), unexpected output after
registration (`o`) and a dropped acknowledgement (`d`). It also kills the role during an
ordinary `r` run. The supervisor must observe EOF and report retirement to the replacement
peer with the same boot, generation, session, lane and worker PID. Python retains the
outstanding request across peer replacement.
The test also injects stale replies and requires verified removal after supervisor loss.

Only a single-slot pass permits six slots. Three workers stay resident while three controls
restart eight times. Memory readings are cgroup samples, not peaks. Registration includes
provider checks. Retirement includes pipe cleanup and redial. Peer replacement adds the
time to start a new peer. Timings exclude production RPC and real object storage.
The workflow prints versions, measurements and classified diagnostics with check line numbers. It publishes no images or artifacts.
