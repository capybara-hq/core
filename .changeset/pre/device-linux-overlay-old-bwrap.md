---
"@capybara-hq/device": patch
---

Linux: sandboxed commands run again. In 0.1.0-rc.60 every sandboxed Linux command failed: with
bubblewrap older than 0.11 (Ubuntu 24.04 ships 0.9, Debian 12 0.8) on `--overlay-src`, and on
every bubblewrap with exit 127, because the runtime's seccomp helper `apply-seccomp` was staged
without its execute bit (`pnpm pack` keeps execute bits only for `bin` entries) inside the
connection directory every command is denied. Now the device mounts each command's overlay itself
(a user and mount namespace of the command's own, `userxattr`) and bubblewrap only binds the
mounted directory; the runtime manifest marks the executable files and staging gives them 0500
whatever the installed mode; the staged helpers are readable inside the sandbox. `login` checks
bwrap, socat, ripgrep, pasta and python3, runs one real sandboxed command through the operation
worker (refusing to log in when it fails although the dependencies are present), refuses `~/.capybara/device` on overlayfs or NFS and a home whose path leaves no room for the unix
sockets, and the network namespace's bridge socket moved to `~/.capybara/device/run/`, one per namespace
instance (in the connection directory its path passed the socket limit with a home of 15 bytes).
bubblewrap and nsenter are resolved to absolute paths once per process.
