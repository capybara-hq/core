# Device model simplification, phase 1: owner devices on the new rules

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development with
> `ai-native-delivery` (waves below). Steps use checkbox (`- [ ]`) syntax.

**Goal:** A person's own computer works for everyday development with no setting changed. It reads
the machine, writes in the conversation's project (or the device workspace in free mode), and reaches the
internet and localhost. Every widening is an ask in the conversation. Interim trust: the machine's
first-use dialog gates running outside the sandbox. Closes core#1543 and the dialog dead-end UX item.

**Architecture:**
- `capybara-device` drops its own sandbox code and runs every sandboxed command through
  `@anthropic-ai/sandbox-runtime`: Seatbelt on macOS, bubblewrap on Linux and WSL2.
- File operations run in-process in Node, under fixed machine rules.
- The kernel sends one `OperationRules` object with every operation on the existing `@1` operation
  surface (protocol 7). It stops applying platform and org ceilings to devices with an owner
  (phase 1: dial-in providers).
- A consent file on the machine and system dialogs replace `policy.json` and the `ceiling` /
  `policy` / `services allow` commands.
- The host gate follows spec §6.2. Host-service stops are also owed when the machine withdraws
  consent, and when an extension's grant is revoked.

**Tech Stack:** TypeScript; `capybara-device` (Node ≥ 22, `@anthropic-ai/sandbox-runtime` 0.0.81
plus a trimmed patch); NestJS kernel with Kysely/PG and BullMQ outbox; Next web on
`@capybara-hq/design`; Vitest; plugins repo (`device-local`, `local-agents`).

**Spec:** `docs/superpowers/specs/2026-12-06-device-model-simplification-design.md` (§5.2, §5.5,
§6.1, §6.2, §6.7, §6.8, §6.9, §8 phase 1, Planning notes). The overview plan's global constraints
apply: [overview](2026-12-11-device-model-simplification.md).

## Global Constraints (phase 1 specifics)

- "Device with an owner" means, in phase 1, a device whose provider serves dial-in
  (`ctx.dialIn`): `device-local`. Phase 3 replaces this test with the `owner` declaration. Use one
  helper, `deviceHasOwner(device)`, so phase 3 changes one place.
- Devices without an owner keep `effectiveDeviceSandbox` and its layers until phase 4.
- Fixed write refusals on the machine, whatever the kernel sends:
  - `/`;
  - the system directories `/System`, `/usr`, `/bin`, `/sbin`, `/etc`, `/var` (except the user's
    temp dirs), `/Library`, `/Applications`, `/opt/homebrew`, `/proc`, `/sys`, `/dev`, `/boot`;
  - any ancestor of the home;
  - the deny list;
  - the protected paths.
- Protected paths are never writable in the sandbox:
  - `~/.zshrc`, `~/.zprofile`, `~/.zshenv`, `~/.bashrc`, `~/.bash_profile`, `~/.profile`,
    `~/.config/fish`;
  - `~/.ssh`, `~/.gnupg`;
  - `.git/hooks` and `.git/config` under any root;
  - capybara-device's state directory;
  - the deny list;
  - the rest of `SANDBOX_*` in `packages/plugin-sdk/src/sandbox-write-denies.ts`.
- Network:
  - public internet open;
  - loopback (`127.0.0.0/8`, `::1`, `localhost`) open and direct;
  - private ranges (10/8, 172.16/12, 192.168/16, fc00::/7, 100.64/10) only through the proxy, and
    only for a host in `rules.privateHosts`;
  - metadata always refused and never reported as askable;
  - unix sockets closed;
  - the sandbox environment sets `HOST=127.0.0.1`.
- Reports: `network.asks` and `network.privateAccess`, deduplicated per operation, at most 20 each.
- Consent dialog wait (designer's call): a request waits at most 90 s for the dialog's answer, then
  answers `consent_needed`. A headless machine answers at once, with the prompt id.
- `DEVICE_PROTOCOL_VERSION = 7`. Every machine must log in again, and no reader for protocol 6 is
  kept.
- Error code `host_gate_closed` is removed. The refusal is `host_consent_missing`, with the kernel
  text "The owner of this computer has not allowed trusted plugins to run programs on it.", or a
  per-service text (Task 12).

## Review Focus

1. **A person in free mode asks the agent to edit `~/.zshrc`.** It must be refused as protected,
   with a clear reason, never offered as a directory ask. (Task 2 test
   `refuses protected paths even when inside a write root`; Task 10 test
   `never proposes a protected path`.)
2. **The agent runs `next dev` in one call and `curl localhost:3000` in the next, on Linux.**
   It must succeed. (Task 5 acceptance test.)
3. **A dev server binds `0.0.0.0` on macOS.** It starts; the LAN residual is stated in the consent
   text; `HOST=127.0.0.1` is in the sandbox environment. (Task 4 test `sets HOST=127.0.0.1`.)
4. **The owner clicks "Don't ask again" on the host-services dialog, then local-agents asks again.**
   Refused at once with `host_consent_missing`, no dialog, until `services enable`. (Task 3 test
   `never state refuses without a dialog`; Task 12 test `maps never to host_consent_missing`.)
5. **An extension's grant is revoked on replica A while its host service runs.** The stop is owed
   in the revoking transaction and delivered from replica B. (Task 12 container test.)

---

## Waves

| Wave | Tasks | Notes |
|---|---|---|
| A | 1 | Contract first: everything else consumes it. |
| B | 2, 3, 4, 5, 8 | Disjoint files (machine rules, consent, macOS backend, Linux backend, migration). |
| C | 6, 9, 12 | 6 needs 2–5; 9 and 12 need 8. 12 is reviewed alone. |
| D | 10, 11, 13 | Kernel crossings and keep awake, on top of 9. |
| E | 14, 15, 16, 17 | Web and plugins. 16 and 17 run in the plugins repo after the core train publishes. |
| F | 18 | Release train, live acceptance, superseded notes. |

---

### Task 1: SDK contract for rules, consent and protocol 7 (core)

**Review: independent** (wire contract of a trust boundary).

**Files:**
- Create: `packages/plugin-sdk/src/device-rules.ts`
- Modify: `packages/plugin-sdk/src/device-protocol.ts` (`DEVICE_PROTOCOL_VERSION` :39,
  `DeviceFeature` :72, `DeviceLocalPolicySummary` :90, `DeviceOwnerCeiling` :651,
  `DevicePolicyChanged` :664, `DeviceHello` :674, `negotiateDeviceProjectReach` :699,
  `BindInstanceResult` :742, res `projectReach` :771, parsers :889–1306)
- Modify: `packages/plugin-sdk/src/device-operation.ts` (`ProjectReachAuthority` :174–218,
  `SandboxOperationScope` :238, `SandboxPermissionSupport.projectReach`, `limitedBy`, parsers)
- Modify: `packages/plugin-sdk/src/device-provider.ts` (`NetworkBlockedHost` :169,
  `ExecResult.network` :189, `ensureService` opts `projectReach` :955–966)
- Modify: `packages/plugin-sdk/src/ctx.ts` (`PersonalDeviceView` :225–240, `DeviceAccessErrorCode`
  :424–453)
- Modify: `packages/plugin-sdk/src/index.ts`; regenerate `packages/plugin-sdk/api/plugin-sdk.api.md`
- Create: `.changeset/device-rules-protocol-7.md` (plugin-sdk minor, device minor)
- Test: `packages/plugin-sdk/test/device-rules.test.ts`, update
  `packages/plugin-sdk/test/device-protocol.test.ts`

**Interfaces:**
- Produces:
  - `interface OperationRules { writeRoots: string[] | "instance"; privateHosts: string[];
    publicNetwork: "open" | { allowlist: string[] }; outsideSandbox?: true }`.
  - `parseOperationRules(x: unknown): OperationRules`. It throws a `TypeError` naming the field.
    Write roots must be absolute and normalized, with at most 64 roots. A private host is a
    hostname, an IP literal or `host:port`, with at most 256 hosts.
  - `interface ExecNetworkReport { asks: string[]; privateAccess: string[] }` and
    `EXEC_NETWORK_REPORT_MAX = 20`. `ExecResult.network?: ExecNetworkReport` replaces `blocked`
    for dial-in machines. `NetworkBlockedHost` stays for devices without an owner until phase 3.
  - `DEVICE_METADATA_CIDRS` and `DEVICE_PRIVATE_CIDRS`, derived from `network-classes.ts`
    (`ADDRESS_CLASS_RANGES`) so that the two stay in step.
  - `machineWriteRootRefusal(path: string, home: string): null | "root" | "system" |
    "home-ancestor" | "denied" | "protected"`. It is the pure, shared form of the fixed refusals
    (global constraints). The machine uses it in Task 2 and the kernel's proposal uses it in
    Task 10. The machine adds its own state and connection directories on top.
  - `type ConsentState = "on" | "off" | "never"`, and
    `interface MachineConsent { revision: number; outsideSandbox: ConsentState;
    hostServices: ConsentState; services: { id: string; digest: string }[] }`.
  - `parseMachineConsent`.
  - `DeviceHello`:
    - adds `consent: MachineConsent`;
    - drops `ownerCeiling`, `policy.allowedDomains`, `mode`;
    - `DeviceFeature` drops `projectReach` and `loopbackPorts`.
  - New event body `{ type: "consent"; consent: MachineConsent }`, replacing
    `DevicePolicyChanged`.
  - `SandboxOperationScope.rules: OperationRules`. It drops `projectReach` and keeps
    `filesystem` / `network` only for devices without an owner.
  - `SandboxBrowseScope` loses reach.
  - `PersonalDeviceView.hostServices: ConsentState | null`. `outsideSandbox` is removed.
  - `DeviceAccessErrorCode` drops `host_gate_closed`.
  - Deleted: `ProjectReachAuthority`, `matchesProjectReachAck`, `narrowerProjectReach`,
    `SandboxProjectReachSupport`, `projectReachNeedsUpdate`, `negotiateDeviceProjectReach`,
    `DeviceOwnerCeiling`, `parseOwnerCeilingReport`, `DeviceProjectReach`.

- [ ] **Step 1: Write the failing tests.**
  - In `device-rules.test.ts`:
    - `parses rules and refuses relative roots`: `parseOperationRules({ writeRoots: ["a"], … })`
      throws `/writeRoots\[0\] must be absolute/`.
    - `accepts instance roots only as the literal`.
    - `caps lists`: 65 roots throws; 21 asks in a report is refused by `parseExecNetworkReport`.
    - `metadata and private CIDRs match the address classes`: `DEVICE_METADATA_CIDRS` contains
      `169.254.0.0/16`, `fe80::/10`, `100.100.100.200/32`, `fd00:ec2::254/128`, `168.63.129.16/32`;
      `DEVICE_PRIVATE_CIDRS` contains `100.64.0.0/10` and `fc00::/7`.
  - In `device-protocol.test.ts`:
    - `hello carries consent`: the parse of a v7 hello returns `consent.revision`.
    - A hello with `ownerCeiling` fails, because unknown keys are refused.
    - `"capybara-device/6"` is refused.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/plugin-sdk/test/device-rules.test.ts
  packages/plugin-sdk/test/device-protocol.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** the types and parsers above. Delete the reach and owner-ceiling exports,
  then follow the compiler through `packages/plugin-sdk` only. Other packages break and are fixed
  by their own tasks: Tasks 6, 9 and 16 consume these types.
- [ ] **Step 4: Run** the tests, then `pnpm gen:sdk-api`. Expected: PASS, and the API report changes.
- [ ] **Step 5: Commit** `feat(plugin-sdk)!: operation rules, machine consent and device protocol 7`.

### Task 2: Fixed machine rules and in-process file operations (core, `packages/device`)

**Review: independent** (machine-side enforcement).

**Files:**
- Create: `packages/device/src/rules/fixed.ts`, `packages/device/src/rules/write-roots.ts`,
  `packages/device/src/files/ops.ts`
- Test: `packages/device/test/rules-fixed.test.ts`, `packages/device/test/file-ops.test.ts`
  (add both to `os-tests.json`: they create symlinks on a real filesystem)

**Interfaces:**
- Consumes: `OperationRules` (Task 1), `DEVICE_DENIED_SECRET_PATHS`, the `SANDBOX_*` lists of
  `sandbox-write-denies.ts`.
- Produces:
  - `interface FixedRules { denyRead: string[]; protectedWrite: string[]; home: string;
    stateDir: string }`.
  - `fixedRules({ home, stateDir, connectionDir, otherConnectionDirs }): FixedRules`. The deny
    list covers the secrets, this program's state, and every other connection's state and working
    directory.
  - `writeRootRefusal(root: string, f: FixedRules): null | "root" | "system" | "home-ancestor" |
    "denied" | "protected"`.
  - `effectiveWriteRoots(rules: OperationRules, f: FixedRules): { roots: string[];
    refused: { root: string; reason: string }[] }`.
  - `class MachineFiles { constructor(f: FixedRules, roots: string[]); readFile(p, opts);
    writeFile(p, bytes, opts); stat(p); list(p, opts); scan(p, opts) }`. The same result shapes as
    today's native helper (`exec/native-helper-client.ts` result types), so `server-ops.ts`
    dispatch stays.
- Algorithm (spec §6.1):
  1. `realpath` the deepest existing ancestor and append the rest.
  2. Refuse what the deny list covers, for reads and writes.
  3. For a write, the resolved path lies under an effective write root and outside
     `protectedWrite`.
  4. Open with `O_NOFOLLOW`, write `<dir>/.capybara-tmp-<random>`, `fsync`, rename into place.
  5. On rename, re-check that the parent's `realpath` still equals the checked one, else remove
     the temp file and refuse.

- [ ] **Step 1: Write the failing tests.**
  - `refuses / , system dirs and home ancestors` (`writeRootRefusal("/")` is `"root"`,
    `"/Users"` is `"home-ancestor"`).
  - `refuses protected paths even when inside a write root`. A write to `<home>/.zshrc` with the
    home as root throws `/protected/`.
  - `refuses a symlink that escapes a root`. `<root>/link -> /etc` and a write to `<root>/link/x`
    is refused.
  - `refuses a symlinked final component` (O_NOFOLLOW).
  - `replaces atomically`: a reader never sees a partial file (write 1 MiB while reading in a
    loop).
  - `parent swapped between check and rename is refused`, through a test seam hook that swaps the
    parent directory for a symlink.
  - `reads anywhere except the deny list`: `~/.ssh/id_ed25519` is refused, `/etc/hosts` is
    readable.
  - `other connections' directories are denied`.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/device/test/rules-fixed.test.ts
  packages/device/test/file-ops.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the interfaces above.
- [ ] **Step 4: Run** the tests. Expected: PASS on macOS and Linux CI.
- [ ] **Step 5: Commit** `feat(device): fixed machine rules and in-process file operations`.

### Task 3: Consent file, on-machine dialogs, `services` and `prompts` (core, `packages/device`)

**Review: independent** (owner consent is the ceiling).

**Files:**
- Create: `packages/device/src/consent/consent-store.ts`, `consent/dialog.ts`,
  `consent/prompts-queue.ts`, `consent/texts.ts`, `commands/prompts.ts`
- Rewrite: `packages/device/src/services/host-consent.ts` (becomes a thin view over the consent
  store), `packages/device/src/commands/services.ts`
- Modify: `packages/device/src/services/supervisor.ts` (`admitHost` :689, `requireConsent` :724,
  `consent` :745, `reconcile` / `hostHolds` :863–910, `watchHostConsent` :948),
  `packages/device/src/commands/login.ts` (the question, and the `--json` event),
  `packages/device/src/args.ts` (`services list|enable|revoke`, `prompts list|allow|deny`)
- Test: `packages/device/test/consent-store.test.ts`, `consent-dialog.test.ts`,
  `prompts.test.ts`, update `host-services.test.ts`, `args.test.ts`, `login.test.ts`

**Interfaces:**
- Consumes: `MachineConsent`, `ConsentState` (Task 1).
- Produces:
  - `connections/<deviceId>/consent.json`, mode 0600, owned by the user, a regular file:
    `{ version: 1, textDigest, consentedAt, outsideSandbox: ConsentState, hostServices:
    ConsentState, services: [{ id, digest, allowedAt }], revision }`. `revision` increments on
    every change.
  - `class ConsentStore { read(): MachineConsent; set(kind: "outsideSandbox" | "hostServices",
    s: ConsentState); allowService(id, digest); revokeService(id); watch(cb) }`. It keeps
    `withPolicyLock`, renamed `withStateLock` once `policy.json` is gone (Task 6).
  - `interface Dialog { ask(q: DialogQuestion): Promise<"allow" | "not-now" | "never" | "timeout">
    }`.
  - `pickDialog(env)` picks one of four implementations:
    - `osascript` (darwin);
    - `zenity` (Linux with `DISPLAY` or `WAYLAND_DISPLAY`, preferred);
    - `kdialog`;
    - `HeadlessDialog`, which enqueues to `prompts.json` and returns `"timeout"` at once with the
      prompt id.
  - `DialogQuestion` is one of `{ kind: "outside-sandbox" }`,
    `{ kind: "host-services", service: { plugin, name, program } }` or
    `{ kind: "service", service, updated: boolean }`.
  - The wait is bounded at 90 s.
- Texts: `consent/texts.ts`, zh and en, picked by `LANG` / `LC_ALL`, or `AppleLanguages` on
  darwin. Exact copy:
  - Outside the sandbox: "Allow Capybara to run commands you approve in conversations outside
    the sandbox on this computer?" / 「允许 Capybara 在这台电脑的沙箱外运行你在会话中批准的命令？」.
    Buttons: Allow / Not now / Don't ask again; 允许 / 暂不 / 不再询问.
  - Host services, combined: "Allow trusted platform plugins to run programs on this computer as
    you? {plugin} wants to start {service} ({program})." / 「允许平台信任的插件以你的身份在这台电脑上运行程序？
    {plugin} 想启动 {service}（{program}）。」.
  - Per service: "{plugin} wants to start {service} on this computer as you: {program}" / 「{plugin}
    想以你的身份在这台电脑上启动 {service}：{program}」. When updated: "{plugin} was updated and wants to
    start the new {service}: {program}" / 「{plugin} 已更新，想启动新版的 {service}：{program}」.
  - Values are inserted as plain text. The osascript argument is passed through `argv`, never
    interpolated into the script.
- Login question (default No): "Allow trusted platform plugins to run programs on this computer as
  you? [y/N]" / 「允许平台信任的插件以你的身份在这台电脑上运行程序？[y/N]」.
  - With `--json`, emit `{ event: "question", id: "host-services", text: { zh, en } }` and read
    one line `{ answer: "yes" | "no" }` from stdin.
  - No sets `hostServices: "off"`, which means ask on the first request. Yes sets `"on"`.
  - The consent text printed at login also states what the web can approve: directories,
    private hosts, outside-sandbox runs after the dialog. It states the macOS LAN residual of a
    server that binds all interfaces. Its digest goes into `textDigest`.
- Admission (`admitHost`, in order):
  1. a host launcher is present (macOS and Linux);
  2. `hostServices === "never"` → `consent_needed { reason: "never" }`, no dialog;
  3. `"off"` → the combined dialog;
  4. the per-service approval for `(id, digest)`; a different digest asks with `updated: true`;
  5. a headless machine returns `consent_needed { prompt: <id> }`.
  - Allow writes the store. Don't ask again sets `"never"`. Not now answers `consent_needed`.
- Commands:
  - `services list` shows the switch and the approvals.
  - `services enable` sets `hostServices: "on"`.
  - `services revoke <ext>.<svc>` removes the approval and stops the service.
  - `services revoke --all` sets `"off"` and stops every host service.
  - `prompts list | allow <id> | deny <id>` answers a queued prompt. Allow records exactly what
    the prompt named (service id and digest).

- [ ] **Step 1: Write the failing tests.**
  - `consent-store`: `writes 0600 and bumps revision`; `refuses a file not owned by the user`;
    `revokeService stops holds` (the watch fires).
  - `consent-dialog`, with a fake `spawn`:
    - `osascript gets values via argv`: the script string contains no plugin name.
    - `zenity picked with DISPLAY`.
    - `headless enqueues a prompt and answers timeout`.
    - `times out after 90 s` (fake timers allowed here: the dialog timer is the unit under test).
  - `host-services`:
    - `never state refuses without a dialog`;
    - `off shows the combined dialog once and Allow sets on plus the service`;
    - `digest change asks with updated`;
    - `prompts allow admits exactly the queued digest`.
  - `login`: `--json emits the question event and stores the answer`.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/device/test/consent-*.test.ts
  packages/device/test/prompts.test.ts packages/device/test/host-services.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Delete `HOST_SERVICE_ALLOW_TEXT` and the `services allow` path. Host
  services stop depending on `mode === "os" && platform === "darwin"`: every non-Windows machine
  gets the launcher (`staged-device.ts:409–436`). The outside-sandbox dialog is called from Task 6's
  operation path; this task provides `ConsentStore` and `Dialog`.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(device)!: consent file, machine dialogs, services enable and prompts`.

### Task 4: macOS backend on sandbox-runtime only (core, `packages/device`)

**Review: independent.**

**Files:**
- Create: `packages/device/src/exec/runtime-backend.ts` (shared by macOS and Linux),
  `packages/device/src/exec/runtime-config.ts`
- Modify: `packages/device/src/exec/operation-worker.ts`. Keep the worker process and journal;
  replace `macNetworkConfig` :277, `mandatoryDenyPatterns` :178 and the protected rules
  :325–354; delete the `kind: "native"` path :886–1172 and the Python temp helpers :408–738.
- Delete: `exec/mac-read-policy.ts`, `exec/mac-write-policy.ts`, `exec/native-helper-client.ts`,
  `exec/read-model.ts` (reach tiers). Move `privateTempParentName` into `runtime-config.ts` if it
  is still needed.
- Modify: `patches/@anthropic-ai__sandbox-runtime@0.0.81.patch`. Keep the resolved-address guard,
  reworked (below), and `allowMachRegister` (Chromium services). Drop `allowedLoopbackPorts`, and
  drop `allowReadExact` / `writeRegexRules` unless a test below needs them. Record each kept piece
  and its upstream request in `patches/README.md`.
- Test: `packages/device/test/runtime-backend-mac.test.ts` (os-tests), rewrite
  `mac-open-network.test.ts`, `srt-patch.test.ts`; delete `mac-read-policy.test.ts`,
  `mac-write-policy.test.ts`, `mac-read-scope.test.ts`, `read-model.test.ts`,
  `native-helper-client.test.ts`

**Interfaces:**
- Consumes: `FixedRules`, `effectiveWriteRoots` (Task 2); `OperationRules`, `DEVICE_METADATA_CIDRS`,
  `DEVICE_PRIVATE_CIDRS` (Task 1).
- Produces:
  - `runtimeConfig(rules: OperationRules, f: FixedRules): SandboxRuntimeConfig`:
    - `filesystem.denyRead = f.denyRead`;
    - `allowWrite` = effective roots plus temp;
    - `denyWrite = f.protectedWrite`;
    - `network.allowLocalBinding = true`, `allowUnixSockets = []`;
    - resolved-address guard: `deny = DEVICE_METADATA_CIDRS ∪ DEVICE_PRIVATE_CIDRS`, with
      exceptions for addresses resolved from `rules.privateHosts` (never metadata);
    - loopback direct;
    - the runtime's `askAll` callback records a refused private host into `asks`, and records an
      admitted private connection into `privateAccess`.
  - `interface RuntimeBackend { exec(op, rules, signal): Promise<ExecResult>; files(rules):
    MachineFiles }`.
  - `sandboxEnv(base)`: adds `HOST=127.0.0.1`.
- Patch change: the guard takes an `allowResolved(host, addr)` predicate, replacing the loopback
  port list. Metadata is checked first and is never admitted.

- [ ] **Step 1: Write the failing tests** (macOS CI runner, real Seatbelt):
  - `loopback listener reached from a second exec`: exec 1 starts `node -e` listening on
    127.0.0.1:0 and writes the port to a file; exec 2 `curl` succeeds.
  - `sets HOST=127.0.0.1`.
  - `private host refused and reported as ask`: an http server bound on the runner's LAN
    address, or a 10.x alias; `curl` via proxy gives `asks: ["10.x.y.z:port"]`.
  - `private host admitted when listed and reported as privateAccess`.
  - `metadata refused and not reported`: `curl 169.254.169.254` fails; `asks` stays empty.
  - `writes refused outside roots and in protected paths`.
  - `unix socket connect refused`.
  - `deny list unreadable`.
  - `approved private host goes through the proxy`: `NO_PROXY` has no private range.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/device/test/runtime-backend-mac.test.ts`.
  Expected: FAIL.
- [ ] **Step 3: Implement.** Python leaves the macOS path entirely. Re-run `pnpm install` to apply
  the patch; `srt-patch.test.ts` covers the guard predicate and the sysctl allows.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(device)!: macOS runs only through sandbox-runtime`.

### Task 5: Linux and WSL2 backend on bubblewrap with one shared loopback (core, `packages/device`)

**Review: independent.**

The spike result is in [§ Linux loopback spike](#linux-loopback-spike) below. This task builds
the recommended mechanism.

**Files:**
- Create: `packages/device/src/exec/linux-netns.ts` (`ConnectionNetns`: holder, pasta, egress
  invariant check, reverse forwarder; per the spike section)
- Modify: `patches/@anthropic-ai__sandbox-runtime@0.0.81.patch` (`linuxNetworkNamespacePid`,
  per-command relay ports, own-port readiness, `NO_PROXY`; see the spike section)
- Modify: `packages/device/src/exec/runtime-backend.ts` (Linux branch), `exec/sandbox-check.ts`
  (`bwrap`, `socat` and the spike's extra binary, with install hints per distribution),
  `commands/login.ts` and `commands/start.ts` (native Windows is refused with "Native Windows is not
  supported; run capybara-device inside WSL2." / 「不支持原生 Windows，请在 WSL2 中运行 capybara-device。」)
- Delete: `exec/linux-operation-backend.ts`, `linux-operation-worker.ts`, `linux-agent.ts`,
  `linux-runtime.ts`, `linux-read-carve.ts`, `linux-mountinfo.ts`, `runtime-source.ts`,
  `runtime-manifest.ts`, `helper-launcher.ts` and their tests
- Test: `packages/device/test/runtime-backend-linux.test.ts` (os-tests, Linux runner)

**Interfaces:**
- Consumes: `runtimeConfig`, `RuntimeBackend` (Task 4).
- Produces: `class ConnectionNetns { start(): Promise<void>; wrap(cmd): string[]; stop(): Promise<void>
  }`. It is owned by the staged device, so there is one per connection. It is started before the
  first operation or service and stopped on every terminal end of the connection.

- [ ] **Step 1: Write the failing test (the acceptance bar)** on the Linux runner:
  - `next-dev style listener shared`: exec 1 runs a node HTTP server on 127.0.0.1:3000 in the
    background; exec 2 `curl -s localhost:3000` prints the body; a sandboxed device service, the
    browser-service stand-in, fetches it.
  - `host loopback reachable`: the test starts a server in the test process on 127.0.0.1; a
    sandboxed `curl` reaches it.
  - `metadata and direct private connects refused`.
  - `namespace has no route but loopback`: `ip route` in a sandboxed exec is empty and a direct
    connect to 1.1.1.1 fails.
  - `two concurrent execs keep their own proxy relays`: no 407.
  - `agent listener reachable from the host on 127.0.0.1 only`, via the reverse forwarder; not on
    the container's other address.
  - `holder exits when the device is killed`.
  - `UDP between two execs`: best effort, `it.skipIf(!udpSupported)` with the reason logged.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/device/test/runtime-backend-linux.test.ts`.
  Expected: FAIL.
- [ ] **Step 3: Implement** per the spike section.
- [ ] **Step 4: Run** the tests. Expected: PASS on the Linux runner.
- [ ] **Step 5: Commit** `feat(device)!: Linux runs through bubblewrap with one loopback per connection`.

### Task 6: Machine wiring, deletions and `status` (core, `packages/device`)

**Files:**
- Modify: `packages/device/src/server-ops.ts` (`serveOperationV3` :129: read `scope.rules`, apply
  `effectiveWriteRoots`, log the rules' source in `commands.log`, route files to `MachineFiles`,
  refuse an `outsideSandbox` call unless consent `"on"`, after showing the outside-sandbox dialog
  when `"off"`).
- Modify: `packages/device/src/staged-device.ts` (hello at :485–525: `consent` replaces
  `ownerCeiling` / `policy` / `mode`; features; the `consent` event on store change; docker
  branches at :225–331 removed).
- Modify: `packages/device/src/staged-connect.ts` (the periodic policy reconcile at :288–300 goes),
  `cli.ts`, `args.ts`, `commands/status.ts` (read-only consent, host-service approvals,
  remembered private hosts once Task 11 sends them, and pinned keys in phase 2),
  `commands/login.ts` (no policy, no reach lines).
- Delete: `commands/ceiling.ts`, `commands/policy.ts`, `commands/keep-awake.ts`, `policy.ts`,
  `policy-store.ts`, `owner-report.ts`, `project-roots.ts` if only reach used it (else keep
  `projects.json`), `docker-host.ts`, `exec/docker*.ts`, the `Policy` / `OwnerCeilingPolicy` /
  `DeviceMode` parts of `state.ts`, `exec/operation-types.ts` reach and ceiling parts
  (`readStrictOwnerCeilingSync`, `intersectOperation`), and the matching tests listed in the device
  mapping (`policy*.test.ts`, `owner-ceiling.test.ts`, `operation-ceilings.test.ts`,
  `ceiling-json.test.ts`, `exec-docker.test.ts`, `docker-*.test.ts`, `helper-containers.test.ts`).
- Keep: `keep-awake.ts` / `wake.ts` (runtime), driven by Task 13's setting instead of `policy.json`.
- Clean-up, no compatibility:
  - `login` deletes the leftovers of the old format in the state directory and in each connection
    directory: `policy.json`, `host-services.json`, the owner-report sidecar, docker-mode
    credentials and the staged runtime directories.
  - `start` with a credential of protocol 6 or older refuses with "Log in again: capybara-device
    login", and reads nothing of the old format.
  - Test: `login removes old-format files`.
- Test: update `staged-device.test.ts`, `start.test.ts`, `login.test.ts`, `status.test.ts`,
  `legacy-removed.test.ts` (asserts the deleted commands print "unknown command").

- [ ] **Step 1: Write the failing tests.**
  - `hello carries consent and no owner ceiling`.
  - `outside-sandbox call shows the dialog when off and runs after Allow`.
  - `never refuses outside-sandbox calls with outside_sandbox_refused`.
  - `rules logged per operation`.
  - `ceiling, policy and keep-awake are unknown commands`.
  - `--mode is refused`.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/device/test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** the wiring and deletions.
- [ ] **Step 4: Run** `pnpm --filter @capybara-hq/device typecheck` and the package tests.
  Expected: PASS.
- [ ] **Step 5: Commit** `feat(device)!: operation rules on the wire; drop policy, ceilings and docker mode`.

### Task 8: Migration for private hosts, conversation directories and machine consent (core, kernel)

**Review: independent** (migration, RLS).

**Files:**
- Create: `packages/kernel/src/migrations/0258_device_owner_rules.sql`
- Modify: `packages/kernel/src/db/kernel-schema.ts`
- Test: `packages/kernel/test/migrations/0258.test.ts`

**Interfaces:**
- Produces three changes:
  - `device_private_hosts`:
    - columns `(id uuid pk, org_id uuid not null, device_id uuid not null references devices on
      delete cascade, host text not null, approval_id uuid null, signature jsonb null, granted_by
      uuid not null, created_at timestamptz default now(), revoked_at timestamptz null)`;
    - a unique partial index on `(device_id, host) where revoked_at is null`.
  - `conversation_device_directories`:
    - columns `(id uuid pk, org_id uuid not null, root_conversation_id uuid not null, device_id
      uuid not null, path text not null, approval_id uuid null, granted_by uuid null, created_at,
      expires_at timestamptz not null, revoked_at)`;
    - a unique partial index on `(root_conversation_id, device_id, path) where revoked_at is null`.
  - `device_machines` gains `consent jsonb null` and `consent_revision integer null`.
- Each new table gets `ENABLE` / `FORCE ROW LEVEL SECURITY` and the org policy in this file,
  matching `0182_rls_policies.sql`'s pattern.

- [ ] **Step 1: Write the failing test.**
  - `0258 creates tables with forced RLS`: query `pg_class.relforcerowsecurity`.
  - `one live host per device`: a second live insert violates the index; insert after a revoke
    succeeds.
  - `cross-org read returns nothing under org scope`.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/kernel/test/migrations/0258.test.ts`.
  Expected: FAIL.
- [ ] **Step 3: Write the migration** (`IF NOT EXISTS`, plain SQL) and schema types.
- [ ] **Step 4: Run** the test plus `pnpm check` (`check:org-filter`, migration numbering).
  Expected: PASS.
- [ ] **Step 5: Commit** `feat(kernel): tables for private hosts, conversation directories and machine consent`.

### Task 9: `operationRules` for devices with an owner; no ceilings on them (core, kernel)

**Review: independent** (authority).

**Files:**
- Create: `packages/kernel/src/sandbox/operation-rules.ts` (`OperationRulesService`),
  `packages/kernel/src/sandbox/device-owner.ts` (`deviceHasOwner`)
- Modify:
  - `sandbox/operation-authority.ts`: `intersectPermissionScope` :189, `resolveBrowse` :250 (no
    `narrowReadRoots`), `readContextLocked` :994 (projectReach :1209); an owner device's scope
    carries `rules`.
  - `sandbox/permission-facts.ts`: `deviceSandboxFacts` :154 short-circuits for owner devices;
    `projectScope` :525 loses reach; `projectReachAuthority` :279 is deleted.
  - `sandbox/permission-availability.ts`: delete `projectReachAvailability` :118 and the
    `device-update` cause for reach.
  - `devices/device-projects.service.ts`: `listFailure` :598; the candidates at :167 browse from
    the reported home; `device.project_outside_mode` is removed; refusals are only the machine's,
    with its reason.
  - `sandbox/device-reports.ts`: `store` :285 stops reading the owner limits.
  - `devices/devices.service.ts` :759 (`deviceSideLayer`).
  - `runtime/context/permission-profile.ts`: an owner device's block says "writable: <roots>;
    reads: the whole machine except secrets; network: internet and localhost open; a private
    address asks; outside the sandbox: per call, approved by …". Register a `DriftReason` in
    `evals/reconstruct.ts`.
- Delete: `sandbox/browse-roots.ts` (`narrowReadRoots`), `test/sandbox/browse-roots.test.ts`.
- Test: `packages/kernel/test/sandbox/operation-rules.unit.test.ts` (unit list),
  `test/devices/projects.http.test.ts` (#1543), `test/evals/reconstruct*.test.ts` zero drift.

**Interfaces:**
- Consumes: `OperationRules` (Task 1); tables (Task 8).
- Produces:
  - `OperationRulesService.forOperation({ orgId, rootConversationId, deviceId, runId }):
    Promise<OperationRules>`. For an owner device:
    - `writeRoots` = the project directory plus the workspace, or the device workspace
      `<home>/.capybara/workspace/<deviceId>` and temp in free mode,
      plus the live `conversation_device_directories` of the root conversation;
    - `privateHosts` = the live `device_private_hosts` plus this run's private-host grants;
    - `publicNetwork: "open"`;
    - `outsideSandbox: true` only when the call carries an approved escalation.
  - It reads PG under the device authority lock (`PermissionAuthorityLock.acquire({kind:"admit"})`).
  - `deviceHasOwner(device): boolean`: in phase 1, the device's provider serves dial-in.
  - The device epoch bumps on a private-host remember or revoke and a
    machine consent revision (Tasks 11–12); a directory grant or revoke bumps the root epoch
    (Task 10). It no longer bumps on ceilings for owner devices.
  - The Full-access consent binds to `(deviceId, epoch revision)`.

- [ ] **Step 1: Write the failing tests.**
  - `operation-rules.unit`:
    - `free mode writes the device workspace, not the home`;
    - `project mode writes project plus workspace`;
    - `approved directories are added until expiry`;
    - `org outsideSandbox off does not change an owner device's rules`.
  - `projects.http`: `add-project accepts a directory under the home on an owner device`. This
    is #1543: previously `device.project_outside_mode`.
  - `projects.http`: `machine refusal carries its reason`, e.g. another connection's directory
    gives `device.project_refused` with `{ zh, en }`.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/kernel/test/sandbox/operation-rules.unit.test.ts
  packages/kernel/test/devices/projects.http.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Run the zero-drift fixture tests before the change (record the
  baseline) and after.
- [ ] **Step 4: Run** the tests plus `pnpm test:unit`. Expected: PASS; zero drift for logs written
  by the new format.
- [ ] **Step 5: Commit** `feat(kernel)!: one rule function for devices with an owner`.

### Task 10: The directory crossing at conversation scope (core, kernel)

**Review: independent.**

**Files:**
- Create: `packages/kernel/src/sandbox/conversation-directories.ts` (`ConversationDirectories`:
  grant, live, revoke)
- Modify:
  - `sandbox/review/permission-candidate.ts` (:480–519): Write / Edit / GenerateImage outside the
    write roots propose the nearest git root of the target, or else its directory. Bash proposes
    the nearest git root of the `cd` target or cwd. Never a path `writeRootRefusal` refuses: the
    kernel copy of the refusal list is the SDK's, so add
    `machineWriteRootRefusal(path, home)` to `device-rules.ts` in Task 1, shared with Task 2.
  - `tools/approvals.service.ts`: an approved `directory` crossing on an owner device writes a
    `conversation_device_directories` row (24 h, `lifetime: conversation`) instead of a per-call
    grant, audits `device.directory_granted`, and bumps the root conversation epoch (the row is scoped to that conversation tree; a device bump would stale other conversations' asks).
  - `tools/pipeline.ts`: a call whose path is covered by a live directory row needs no ask.
- Git-root lookup: through the existing kernel-read surface (`resolveKernelRead`), a `stat` of
  `<ancestor>/.git` walking up at most 12 levels.
- Card copy, as approval detail fields rendered by the web (Task 15): 「允许智能体在本次会话中写入
  {path}？」 / "Allow writing in {path} for this conversation?".
- Test: `packages/kernel/test/tools/directory-crossing.test.ts` (integration),
  `test/sandbox/review/permission-candidate.unit.test.ts`

- [ ] **Step 1: Write the failing tests.**
  - `proposes the git root`.
  - `never proposes a protected path`: a Write to `~/.zshrc` in a project conversation gives
    `refused`, not an ask.
  - `approved directory covers later calls in the same conversation`.
  - `does not cover another conversation`.
  - `expires after 24 h`.
  - `audit row written`.
- [ ] **Step 2: Run** the two test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(kernel): conversation-scoped directory approvals on devices with an owner`.

### Task 11: The private-host ask, remembered and audited (core, kernel)

**Review: independent** (multi-replica revocation).

**Files:**
- Create: `packages/kernel/src/sandbox/private-hosts.ts` (`DevicePrivateHosts`: remember, live,
  revoke; the revoke owes `device-private-host-revoke`)
- Modify:
  - `tools/network-asks.ts`: `planNetworkAsk` :438 accepts the owner report's `asks` as class
    `private`. The options are "Allow on this device" (`always`) and "Deny"; no run grant.
  - `tools/approvals.service.ts`: an approved private host writes `device_private_hosts` only when
    the approver is the person; an automatic approval is a run grant.
  - `tools/pipeline.ts`: `networkBlocked` :3794 for owner devices; audit
    `device.private_host_accessed` once per (operation, host) from `privateAccess`.
  - `infra/outbox/registry.ts`: register the revoke job.
  - `devices/devices.controller.ts`: `GET /orgs/:org/devices/:id/private-hosts`, and
    `DELETE …/private-hosts/:id`, owner or org admin. Register error codes in `errors.ts`.
  - The Platform operation (`check:platform-ops`): the read is an operation; the revoke is an
    operation that only narrows.
- The revoke job asks the provider to kill that device's commands holding the host. In phase 1
  that is all of the device's running and background commands (`killTagged` with the device's
  run tags). It stays owed until the provider acknowledges it.
- Card copy: 「允许在这台设备上访问内网地址 {host}？」 / "Allow reaching the private address {host} on
  this device?".
- Test: `packages/kernel/test/tools/private-host-ask.test.ts` (integration),
  `packages/kernel/test/sandbox/private-host-revoke.container.test.ts` (container list)

- [ ] **Step 1: Write the failing tests.**
  - `asks on first private access`.
  - `person's approval is remembered for the device`.
  - `review-model approval is a run grant only`.
  - `metadata never asks`.
  - `accessed audit once per operation and host`.
  - container: `revoke on replica A kills running commands through replica B's job and new
    admissions see it at once`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(kernel): private-host asks remembered per device`.

### Task 12: Host gate, machine consent report and owed stops (core, kernel)

**Review: independent, alone** (trust boundary): reviewed by this line's own review session
on the most capable model.

**Files:**
- Modify:
  - `device-access/host-gate.ts`: `HostGateRefusal` and `refusal()` :37 replaced; `admit()` :54
    keeps the lock and dispatch.
  - `device-access/host-services.ts`: admission order at :128–161; `gateClosed` :975 deleted;
    consent mapping at :793.
  - `dial-in/machines.ts`: `recordConnect` stores `consent` and `consent_revision` from the hello.
  - A new `dial-in/machine-consent.ts` (`MachineConsents.record(deviceId, consent)`,
    `@Transactional`): it audits `device.consent_reported` and owes stops for withdrawn services
    or for `hostServices` leaving `"on"` / `"off"` to `"never"`.
  - `extensions/revocation.ts`: `record` :202 is used by `revokeKeys` :144 and `revoke` :167.
  - `extensions/revision-grants.ts`, `extensions/permissions.service.ts`: `revokeIn` :611.
  - `device-access/host-service-stop.ts`: a new `oweHostServicesStopOfExtension(orgId | null,
    plugin, reason)`.
- Admission order (spec §6.2 plus the local agents scope rules), each with its code:
  1. `host_not_declared` / `invalid_request`;
  2. `capability_missing`: extension off;
  3. `not_owner`;
  4. `not_personal_device`: also when `deviceHasOwner` is false or the provider lacks host
     services;
  5. `host_consent_missing` when the stored consent's `hostServices` is `"never"`, text "The owner
     of this computer has not allowed trusted plugins to run programs on it.";
  6. the provider's refusal for the dialog or per-service consent, mapped to
     `host_consent_missing`:
     - text "Waiting for the owner to allow {service} on the computer." for a dialog timeout;
     - "Run capybara-device prompts allow {id} on the computer." for a headless prompt.
- Owed stops, each in the same transaction as its cause:
  - machine consent withdrawn (a service gone from `services`, or `hostServices` set to `"never"`);
  - a revision grant revoked whole;
  - `permissions.deviceaccess.host:*` revoked by `revokeKeys`;
  - an org-level revocation;
  - the grant leaving `approved | partially_revoked` by any other transition. The implementer
    lists every writer of `extension_revision_grants.state` (grep) in the PR description and
    covers each one.
- Test:
  - update `packages/kernel/test/device-access/host-services.test.ts`;
  - new `test/device-access/host-consent-report.test.ts`;
  - new `test/device-access/host-stop-on-revocation.container.test.ts` (container list).

- [ ] **Step 1: Write the failing tests.**
  - `maps never to host_consent_missing`: the kernel refuses without calling the provider.
  - `org outsideSandbox off no longer closes the gate`.
  - `consent report withdrawing a service owes its stop`.
  - `revokeKeys of host key owes stops`.
  - `whole revoke owes stops`.
  - container: `revocation on replica A stops the host service placed through replica B`. It
    asserts that the fake dial-in machine received `service.stop` and that the row is gone.
- [ ] **Step 2: Run** the three test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS. Then `pnpm gen:sdk-api` if `ctx.ts` docs changed.
- [ ] **Step 5: Commit** `feat(kernel)!: host gate on machine consent; stops owed on consent and grant revocation`.

### Task 13: Keep awake as a device setting (core, kernel + device + design-free web hook)

**Files:**
- Create: `packages/kernel/src/migrations/0259_device_keep_awake.sql` (`devices.keep_awake text
  null check (keep_awake in ('off','while-busy','connected'))`)
- Modify: `devices/devices.controller.ts` (PATCH accepts `keepAwake` for owner devices only),
  `dial-in/gateway.ts` (send `{ type: "settings", keepAwake }` after the hello and on change; best
  effort, no outbox, because it carries no security meaning), `packages/plugin-sdk/src/device-protocol.ts`
  (the `settings` request body), `packages/device/src/staged-session.ts` (apply it to `KeepAwake`)
- Test: `packages/kernel/test/devices/devices.http.test.ts` (the keep-awake cases), `packages/device/test/keep-awake.test.ts`

- [ ] **Step 1: Write the failing tests.**
  - `PATCH keepAwake on an owner device is sent to the machine`.
  - `refused on a device without an owner`.
  - `machine applies settings frame`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** The default is `while-busy`, as today.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: keep awake moves to the device page`.

### Task 14: Device page: Approvals, keep awake, picker refusals, no local/cloud wording (core, web)

**Files:**
- Create: `apps/web/src/components/DeviceApprovalsSection.tsx`
- Modify:
  - `apps/web/src/components/DeviceOverviewSection.tsx`: :64 swaps `DeviceNetworkSection` for
    `DeviceApprovalsSection` on owner devices, and adds the §5.2 wording of what the device may do.
  - `apps/web/src/app/(app)/devices/[id]/view.tsx`: drop `deviceCeilingMark` :174/:210; add a
    keep-awake `Select` in the overview for owner devices.
  - `apps/web/src/components/DeviceProjectsSection.tsx`: `refusalReason` :175 is the only refusal
    shown; remove the `device.project_outside_mode` mapping.
  - `apps/web/src/lib/devices.ts`: types; `listPrivateHosts`, `revokePrivateHost`, `setKeepAwake`.
  - `apps/web/src/lib/query/devices.ts`: `devicePrivateHostsQuery`.
  - `messages/en.json`, `messages/zh.json`: new keys; drop the ceiling keys used only by owner
    devices.
- Approvals section: remembered private hosts with revoke (`DangerConfirm`), and the host services
  the machine reports allowed (from `consent.services`), read only, with the note 「在这台电脑上用
  capybara-device services revoke 撤销」 / "Revoke on the computer with capybara-device services
  revoke".
- **(small)** i18n sweep: rewrite the "local device" / "cloud device" strings listed in the web
  mapping, for example `errors.device.files_lost`, `files_on_device`, `chat.deviceOffline`, and
  `admin.overview.health.deviceParts.dialIn` (zh 本机). Name the device and its provider instead.
  Assigned to Antigravity.
- Layout: the section uses existing design components inside the approved device page layout, so
  no new mockup is needed. The PR carries screenshots at the expanded, medium and compact sizes.
- Test: `apps/web/test/device-approvals.test.tsx`, update `device-page.test.tsx`,
  `device-projects.test.tsx`

- [ ] **Step 1: Write the failing tests.**
  - `owner device shows approvals, not network`.
  - `revoke calls DELETE and invalidates`.
  - `keep awake select only for owner devices`.
  - `no "local"/"cloud" wording in device strings`: scans the en/zh keys under `device*`,
    `chat.deviceOffline` and `errors.device`.
- [ ] **Step 2: Run** `pnpm exec vitest run apps/web/test/device-approvals.test.tsx
  apps/web/test/device-page.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.** Run `pnpm check:web-ui` and `pnpm check:i18n`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): device approvals section and keep awake on the device page`.

### Task 15: Conversation cards for directories and private hosts (core, web + design)

**Files:**
- Modify:
  - `apps/web/src/components/ApprovalCard.tsx`: `commandLeadOf` :696 directory lead with the
    conversation scope copy; a private-host card via `networkAskOf` :727 with the options "Allow on
    this device" / "Deny".
  - `packages/design/src/conversation/hitl.tsx`: `NetworkAsk` :87 gains `variant: "private"`.
  - `apps/web/src/components/conversation/PermissionPicker.tsx`: `fullAccessReachesOutside` :131
    and the consent text :400–470 read the owner device's rules, not ceilings.
  - `apps/web/src/components/conversation/NetworkFacts.tsx`: no org layer for owner devices.
  - The `/dev/ui` catalog `apps/web/src/dev/catalog/conversation-blocks.tsx`: add
    `approval-block-directory-conversation` and `approval-block-network-private`. The visual
    baselines are rendered by the `visual-update` workflow.
- Test: update `approval-card.test.tsx`, `permission-picker.test.tsx`, `network-facts.test.tsx`

- [ ] **Step 1: Write the failing tests.**
  - `directory card reads "Allow writing in ~/code/app for this conversation?"`.
  - `private card offers Allow on this device and Deny only`.
  - `full access text on an owner device names per-call outside-sandbox approval`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): directory and private-host approval cards`.

### Task 16: `device-local` on protocol 7 (plugins)

**Review: independent** (the provider is the kernel's side of the machine boundary).

**Files (plugins repo, `plugins/device-local`):**
- Modify:
  - `src/hello.ts`: `decideHello` :86 stores `consent`; drop the owner report at :128; the
    `consent` event goes through `ctx.devices.reportChanged`.
  - `src/provider.ts`: `commandLimits` :153 becomes `scope.rules` passed through unchanged;
    `scopedCall` :240 without the reach gate; `ensureService` :628 without `loopbackPorts` and
    `projectReach`.
  - `src/frames.ts`: `consent_needed` maps to `host_consent_missing` with the machine's `reason`
    / `prompt`; delete `ReachReply` :51.
  - `src/report.ts`: drop `localChangeHint` :304 and `limitedBy`; the description uses the §5.2
    wording; `supportOf` :369 reports `outsideSandbox` from the consent being not `"never"`.
  - `src/project-refusal.ts`: drop `outside-reach`.
- Delete: `src/owner-report.ts`, `src/project-reach.ts`, `test/owner-report.test.ts`.
- Create: `migrations/0010_drop_reach_proof.sql`, contracting `0004`'s table.
- Bump the SDK to the phase 1 release (one pnpm override).
- Test: update `test/hello.test.ts`, `provider.test.ts`, `services.test.ts`, `e2e.test.ts`.

- [ ] **Step 1: Write the failing tests.**
  - `hello stores consent and reports it`.
  - `rules pass through to the machine unchanged`.
  - `consent_needed with prompt maps to host_consent_missing naming prompts allow`.
- [ ] **Step 2: Run** `pnpm --filter @capybara-hq/plugin-device-local test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(device-local)!: device protocol 7 with operation rules and machine consent`.

### Task 17: `local-agents` readiness steps on the new consent (plugins) **(small)**

**Files (plugins repo, `plugins/local-agents`):**
- Modify:
  - `src/page.ts`: delete `allowCommand` :51 and `STEP_OUTSIDE_SANDBOX` :72; `stepAllow` :56
    gets the new text; `stepOfBlocked` :176 handles the cases below; `outsideSandbox` checks at
    :286/:318/:380 become `hostServices` checks.
  - `src/device-link.ts`: `REFUSALS` :87 drops `host_gate_closed`.
  - `src/target.ts` :310.
  - `README.md` :41–45.
  - `page-types.ts` :67.
- `stepOfBlocked` cases:
  - `host_consent_missing` with `hostServices === "never"`: 「这台电脑的主人没有允许平台信任的插件在上面运行程序。在这台
    电脑上运行 capybara-device services enable 后重试。」 / "The owner of this computer has not allowed
    trusted plugins to run programs on it. Run capybara-device services enable on it, then try
    again."
  - Otherwise, "waiting for the dialog": 「请在这台电脑弹出的对话框中允许本地智能体。没有图形界面的电脑上运行
    capybara-device prompts list。」 / "Allow local agents in the dialog on this computer. On a computer
    without a display, run capybara-device prompts list."
- Test: update `test/page.test.ts` (`never shows services enable`, `pending shows the dialog
  step`).

- [ ] **Step 1: Update the tests.** **Step 2: Run** (FAIL). **Step 3: Implement.** **Step 4: Run**
  (PASS). **Step 5: Commit** `feat(local-agents): readiness steps follow the machine's dialogs`.

### Task 18: Train, live acceptance and superseded notes

- [ ] Core version PR, then the plugins SDK bump PR (Tasks 16–17), the plugins version PR, and
  the core pin bump.
- [ ] **(small)** Superseded notes, in the PR that deletes the code (Antigravity):
  - `2026-11-23-docker-device-without-host-python-design.md` (whole);
  - `2026-12-01-org-security-ceilings-design.md` §Project reach;
  - `2026-12-01-local-agents-design.md`: the host gate (call 1) and the CLI consent (call 3).
    Point to this spec's §6.1, §6.2 and §6.7.
- [ ] Live acceptance on a real Mac and on a real Linux desktop and headless box. Upgrade local dev
  first, and prod at the end of the phase only:
  1. Log in, answer No to the host-services question, open a conversation in free mode, write a
     file in the device workspace; then write in `~/scratch`: the directory card appears; Allow for
     this conversation.
  2. Add a project from the picker under the home (#1543).
  3. `next dev` in one call, `curl localhost:3000` in the next, the browser service opens it.
  4. `curl http://<LAN host>`: the card appears; Allow on this device; the next call reaches it;
     revoke on the device page; the next call asks again.
  5. `curl 169.254.169.254` fails with no card.
  6. An outside-sandbox command: the machine dialog appears once; Allow; it runs.
  7. local-agents: the combined dialog appears; Allow; the per-service dialog after a plugin
     upgrade says "updated".
  8. Headless Linux: `prompts list` / `prompts allow`.
  9. `services revoke --all` stops the daemon; the kernel's row is settled.

---

## Linux loopback spike

Run on 2026-12-11 in a local Docker container (Ubuntu, unprivileged user, sandbox-runtime 0.0.81
with our patch, `passt` 2025_05_03). The full report and scripts are in `.spike/` of the plan
worktree, which is not committed.

| Candidate | 1 shared listener | 2 curl in 2nd exec | 3 service reaches it | 4 host loopback | 5 host reaches agent | 6 public via proxy | 7 metadata / private direct refused | 8 UDP |
|---|---|---|---|---|---|---|---|---|
| A: holder netns + static forwarders | pass | pass | pass | listed ports only | listed ports only | pass | pass | partial |
| **B: holder netns + `pasta`** | pass | pass | pass | pass (`-T auto`) | pass (forwarder) | pass | pass | pass (`-U auto`) |
| C: per-command netns, loopback via proxy | fail (Bad Gateway) | fail | fail | proxy-aware only | fail | pass | pass | fail |

**Decision: B.**

- **Holder.** One holder namespace per connection, created at the first sandboxed exec or service
  start: `unshare --user --net --map-current-user --keep-caps sh -c 'ip link set lo up && echo
  ready && exec cat >/dev/null'`. The device spawns it with a close-on-exec stdin pipe and keeps
  the pipe open. Device exit, even SIGKILL, closes the pipe and the holder exits. The device
  reaps it.
- **Forwarder.** `pasta -q -T auto -U auto --no-map-gw --no-dhcp --no-ndp --no-dhcpv6 --no-ra
  <holderPid>`. It mirrors the host's loopback listeners into the namespace, TCP and UDP, with
  about 1 s of scan delay. pasta exits with the holder.
- **Egress invariant.** The namespace's tap stays unconfigured, so the only way out is the
  runtime's proxy. After start, the device checks that the namespace has no non-loopback address
  or route, and refuses to run if it has. This is a test (Task 5).
- **Host → agent server.** Not pasta's `-t auto`: it binds `*:port` on every interface and lets
  other connections reach this one. Use a device-side reverse forwarder bound to `127.0.0.1` that
  polls `/proc/<holderPid>/net/tcp{,6}` for listeners and bridges through a unix socket. A port
  already taken on the host is skipped and logged.
- **sandbox-runtime patch** (Task 5 owns it):
  - new option `network.linuxNetworkNamespacePid`. When set, omit `--unshare-net` and render
    `nsenter --preserve-credentials --user --net -t <pid> -- bwrap …`, including the `--args <fd>`
    form;
  - the in-sandbox relays use per-command ports (or per-command `127.x.y.z` addresses) instead of
    the fixed 3128/1080. A shared namespace otherwise makes one command reach another's relay and
    get 407;
  - the readiness wait checks its own port;
  - `NO_PROXY = localhost,127.0.0.0/8,::1`. The runtime lists the private ranges in `NO_PROXY`,
    which would keep approved private hosts away from the proxy. That applies on macOS too:
    Task 4 checks it.
- **Requirements.**
  - `passt` (Debian ≥ 12, Ubuntu ≥ 22.04, Fedora and Arch package `passt`), `bubblewrap`, `socat`,
    and util-linux `unshare` / `nsenter`. `login` probes `pasta --help` for `-T` / `--no-map-gw`.
  - Ubuntu 24.04's `kernel.apparmor_restrict_unprivileged_userns=1` would stop the holder's `ip
    link set lo up`, the same restriction sandbox-runtime documents for its seccomp helper. The
    check covers the holder and prints the fix.
  - WSL2: user namespaces work. In mirrored networking mode, Windows-side listeners are reachable
    but not mirrored by `-T auto`; documented.
- **Background processes.** A process started with `&` dies when its command ends, because bwrap
  gives each command its own PID namespace, whatever the network. The acceptance test's background
  `next dev` is therefore the kernel's managed background exec (a long-lived device exec), as
  Bash `run_in_background` already is. The model's sandbox facts say that shell `&` does not
  outlive the call on this device. That text is part of Task 9's `DriftReason`.
