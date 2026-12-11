# Dependency patches

`pnpm` applies each file here to the pinned version named in `pnpm-workspace.yaml`
(`patchedDependencies`). After changing a patch, run `pnpm install` to apply it.

## `@anthropic-ai__sandbox-runtime@0.0.81.patch`

capybara-device runs every sandboxed command through `@anthropic-ai/sandbox-runtime` (device model
simplification design, §6.1). The patch holds only what the device's rules need and the runtime
lacks. Each piece has an upstream request to open; once upstream covers a piece, drop it here and in
`packages/device/test/srt-patch.test.ts`.

| Piece | Files | Why the device needs it | Upstream request |
|---|---|---|---|
| `network.allowResolved(hostname, address, port)` | `resolved-address-guard.js`, `sandbox-config.js` | The resolved-address guard asks the embedder about an address it would refuse (a closed class, `deniedResolvedAddresses`, this host's addresses): the device admits loopback and the private hosts the operation's rules approve, and records refused and admitted private hosts for the exec result (`network.asks`, `network.privateAccess`). Link-local, cloud metadata and `deniedDomains` literals are decided first and never reach the predicate. A throwing predicate refuses. | A guard hook for per-destination decisions on resolved addresses, with metadata always closed. |
| `network.resolvedAddressStrict` | `resolved-address-guard.js`, `sandbox-manager.js`, `sandbox-config.js` | Judges an IP-literal destination by the same address rules as a resolved name (upstream skips literals), in the proxy's request filter before any allow rule, and gives `localhost` names and allow-listed literals no carve-out over the closed classes, so only `allowResolved` opens them. Without it `curl http://10.0.0.5/` would reach a private host no rule approved. | Judge IP literals by the resolved-address rules (an option, or by default). |
| `network.fakeIpDoh` | `resolved-address-guard.js`, `sandbox-config.js` | Behind a fake-IP resolver (an OpenClash-style router answering every name with 198.18.0.0/15) the guard cannot judge an answer; it re-resolves the name over DNS-over-HTTPS to IP-literal endpoints and judges the real answer, or refuses. Without it a LAN name the router maps to a fake address would reach a private host unapproved. | DNS-over-HTTPS fallback for fake-IP answers in the guard. |
| `network.allowMachRegister` | `macos-sandbox-utils.js`, `sandbox-manager.js`, `sandbox-config.js` | A device service (the browser) runs the full Chromium build, which registers its `MachPortRendezvousServer.<pid>` service; Seatbelt refuses `mach-register` without a rule. Names need three dotted labels before an optional trailing `*`. | `mach-register` allowances beside `allowMachLookup`. |
| `filesystem.writeRegexRules` (with `vnodeType`) | `macos-sandbox-utils.js`, `sandbox-manager.js`, `sandbox-config.js` | Ordered raw Seatbelt write rules emitted after every other write rule, for what deny globs cannot express (`gitWriteRules` in `packages/device/src/exec/runtime-config.ts`): the `.git` node itself (a glob deny always covers the subtree too, which would stop git), `*.git` bare-repository directories and their `config`, `hooks` and `info/attributes`, no `HEAD` file outside git's own places, no directory holding one moved out of `.git`, and no directory or symbolic link moved or made into `.git/modules`, `.git/worktrees` or `.git/info` (Seatbelt checks a rename only at the moved node's own paths). `vnodeType` (`DIRECTORY` or `SYMLINK`) renders `(require-all (vnode-type …) (regex …))`, so git's file renames inside `.git` keep working. Each rule names `file-write-create` and `file-write-unlink` besides `file-write*`: Seatbelt lets a specific allow win over a later wildcard-only deny. The worker refuses a runtime whose filesystem schema does not keep `writeRegexRules` with `vnodeType`. macOS only. | Exact-node and vnode-type write rules (or raw rule passthrough) in the macOS profile. |
| `network.linuxNetworkNamespacePid` | `linux-sandbox-utils.js`, `sandbox-manager.js`, `sandbox-config.js` | Linux: every sandboxed command and service of a connection shares one loopback (a dev server started by one command is reached by the next and by the browser service). With the option set, bwrap runs as `nsenter --preserve-credentials --user --net -t <pid> -- bwrap …` (also in the `--args <fd>` form) and without `--unshare-net`; the device owns that namespace (`packages/device/src/exec/linux-netns.ts`: no route but loopback, so the proxy stays the only way out). | Join an embedder-owned network namespace instead of a new one. |
| Per-command relay address | `linux-sandbox-utils.js`, `sandbox-utils.js` | In a shared namespace the fixed relays on 3128 / 1080 collide: the second command's relay fails to bind and its proxy settings reach the first command's relay, whose credential differs (407). With `linuxNetworkNamespacePid` each command's relays listen on its own `127.x.y.z` (the proxy variables name it: `generateProxyEnvVars`'s `proxyHost`), and the readiness wait looks for those two listeners in `/proc/net/tcp`, not the namespace-wide socket count other commands already satisfy. | Per-command relay addresses and own-port readiness in a shared namespace. |
| `filesystem.linuxOverlays` | `linux-sandbox-utils.js`, `sandbox-manager.js`, `sandbox-config.js` | Linux: a write root listed there is mounted as an overlay instead of a writable bind (`--overlay-src <root> --overlay <upper> <work> <root>`): the command writes the device's upper directory, and the device merges into the root only what the macOS write rules allow (`packages/device/src/exec/linux-overlay.ts`). bubblewrap can refuse no name that does not exist yet (a new `.git`, a `HEAD`, `.envrc`), and an earlier quarantine that renamed such names after the fact lost races; under the overlay nothing reaches the machine unvetted. A listed root the wrap cannot mount (missing, a link) refuses the wrap. The worker refuses a runtime whose filesystem schema drops `linuxOverlays`. | Overlay write roots with an embedder-owned upper directory. |
| `hw.product`, `kern.hv_vmm_present` sysctl reads | `macos-sandbox-utils.js` | Chromium reads both at start; without them it aborts inside the sandbox. | Add both to the profile's `sysctl-read` allow list. |

Dropped in the device model simplification (phase 1): `allowedLoopbackPorts` (loopback is open
now, `allowResolved` admits it) and `filesystem.allowReadExact` (reads are the whole machine minus
the deny list). The protected names are runtime deny globs, as written and in any case
(`mandatoryDenyPatterns`).

Seatbelt regex caveat (macOS 26): inside a group, a negated bracket holding both `/` and `.`
(`([^/.][^/]*)`) matches as if it were `[^/]`; write rules avoid such brackets.

Not patched, set by the device instead: the runtime's `NO_PROXY` lists the private ranges and
link-local, which would keep an approved private host away from the proxy; the device sets
`NO_PROXY=localhost,127.0.0.0/8,::1` (and `HOST=127.0.0.1`) inside the sandbox, after the runtime's
own environment (`sandboxShellPrefix`). Upstream request: a loopback-only `NO_PROXY` option.
