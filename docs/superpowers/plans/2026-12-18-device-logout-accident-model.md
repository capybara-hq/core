# Device Logout (Accident Model) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Logout stops local work, confirms it, then gives up and removes the pinned credential, and every restart reconciles the previous run before new dispatch, all crash-safe under ordinary fsync durability.

**Architecture:** A per-connection operation record (`device/operations/<id>.json`, checked `writePrivate`, compare-and-swap on `revision`) carries run and logout state across crashes; two async PID+boot locks serialize live processes only. `start` reconciles a crashed run before `beginRun`; `logout` walks durable phases with two gates.

**Tech Stack:** TypeScript, Node `fs`, vitest; `packages/device` only.

**Spec:** `docs/superpowers/specs/2026-12-18-device-logout-accident-model-design.md`

## Global Constraints

- Accident model only: trust the installed program and local account. No OS admission authority, rollback defence, loader binding or disk qualification.
- Never replay a start: in-flight commands, sandboxes and host launches found after a crash are stopped or reported lost, never re-executed.
- Keep the credential byte for byte, with zero deployment requests, while a stop is unconfirmed, a crashed run is unreconciled, or an /8 dependency is known or possible (M7).
- Every owed item (pending stop, debt, receipt) is written with checked `writePrivate` before its effect or acknowledgement.
- Paths relative to `packages/device/`; imports only `@capybara-hq/plugin-sdk`; no kernel change.
- Tests: temporary roots, injected crash points (`crashAt(label)` throwing), injected fetch, managers, processes and clocks; no sleeps, per-test timeouts or real accounts, services or deployments. macOS and Linux both supported; OS-only tests go into `test/os-tests.json`.
- No compatibility readers for the superseded drafts (pre-0.1.0). Changeset on `@capybara-hq/device` in the last task.
- Test-first: commit the failing test, show the named assertion red, then implement. Run `pnpm lint` and `pnpm typecheck` before each commit.

## Review Focus

1. A crash right after `giveUpSent` is written but before the request: the rerun resends with the same pin and never another credential (Task 5).
2. A credential replaced (re-login or manual copy) between gate 1 and unlink: nothing is removed (Task 5).
3. A managed service restarts the program (launchd `KeepAlive`, systemd `Restart=`) while logout is `pending`: `start` refuses to dispatch (Task 4).
4. A directory sync fails while recording a pending stop: the stop request is not acknowledged (Task 2).
5. A connection created before this change has journals but no record: `start` and logout reconcile it as a crashed run and proceed, never as first use and never stuck (Task 4).

---

## Task order

Tasks 1–5 supply the mechanisms re-login Task 4 consumes (`selectCredential`,
`withLogoutOwner`, `acquireRuntime`, `readConfirmation`, `inspectLogout`, conditional
unlink, the operation record). Task 6 joins re-login Task 5. Tasks run strictly in
order 1 → 6 (each consumes the previous one's interfaces).

### Task 1: Select and pin one credential

**Files:**
- Modify: `src/state.ts`, `src/connections.ts`, `src/cli.ts`, `src/commands/logout.ts`
- Test: `test/cli-connections.test.ts`, `test/state.test.ts`

**Interfaces:**
- Produces: `selectCredential(dir: string): { cred: Credential; file: string } | { refused: "unreadable" | "symlink" | "absent" }`; `interface CredentialPin { deviceId: string; deployment: string; orgId: string; dev: number; ino: number; sha256: string }`; `pinCredential(dir: string): CredentialPin | { refused: string }`; `samePin(a: CredentialPin, b: CredentialPin): boolean`.

- [ ] **Step 1: Write failing tests** `logout keeps an unreadable credential` and `logout keeps a dangling symlink`: explicit-ID logout returns nonzero, `fetch` called 0 times, the entry and target bytes unchanged. `pinCredential changes when the file is replaced with identical bytes`: `samePin` is false after `rename` of a copy.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/device/test/cli-connections.test.ts packages/device/test/state.test.ts -t 'keeps an unreadable|dangling symlink|pinCredential'` — FAIL (today logout removes the path).
- [ ] **Step 3: Implement** the three functions in `state.ts` (`lstat`, `O_NOFOLLOW` read, hash). Route every credential reader in `connections.ts`, `cli.ts` and `commands/logout.ts` through `selectCredential`; update the existing explicit-ID cleanup cases that expected removal.
- [ ] **Step 4: Run Step 2** — PASS; then the whole two files.
- [ ] **Step 5: Commit** `feat(device): select and pin one credential for logout`.

### Task 2: Checked durable writes and the operation record

**Files:**
- Modify: `src/state.ts` (`writePrivate`), `src/exec/operation-supervisor.ts` (journal write)
- Create: `src/operations.ts`
- Test: `test/state.test.ts`, `test/operation-supervisor.test.ts`, `test/placements.test.ts`

**Interfaces:**
- Consumes: `CredentialPin` (Task 1).
- Produces: `OperationRecord` as in the spec; `readOperations(machineDir: string, deviceId: string): OperationRecord | "absent" | "unreadable"`; `updateOperations(machineDir: string, deviceId: string, change: (r: OperationRecord | undefined) => OperationRecord): OperationRecord` — read, apply and write inside a synchronous `withStateLock` on `device/operations/<id>.lock`, `revision` +1; after a thrown write the caller re-reads. `writePrivate` throws on a failed directory sync on `darwin`/`linux` and syncs newly created parents.

- [ ] **Step 1: Write failing tests** with an injected `fs` seam (`setFsForTest`): `writePrivate throws when the directory sync fails`; `a new parent directory is synced`; `concurrent updates keep both fields` (two `updateOperations` calls interleaved through the injected fs, one writing `run`, one `logout`; both present after); `a placement pending stop is not acknowledged when its write fails` (placements store returns the error, no ack callback). Keep a regression guard `journal append fails when the directory sync fails` in operation-supervisor (already green today).
- [ ] **Step 2: Run** `pnpm exec vitest run packages/device/test/state.test.ts packages/device/test/placements.test.ts packages/device/test/operation-supervisor.test.ts -t 'directory sync|parent directory|keep both fields|not acknowledged'` — FAIL except the journal guard.
- [ ] **Step 3: Implement** the checked sync in `writePrivate`, then `operations.ts` (file `device/operations/<deviceId>.json` under the machine directory, `0600`, written only through `writePrivate`). Audit callers of `writePrivate` in `debt-keys.ts`, `legacy-settlement.ts`, `services/{placements,host-launcher}.ts`, `consent/consent-store.ts` so an exception stops the dependent effect (no `catch {}` around owed writes).
- [ ] **Step 4: Run Step 2** — PASS; then `pnpm exec vitest run packages/device/test` for regressions.
- [ ] **Step 5: Commit** `feat(device): checked durable writes and a per-connection operation record`.

### Task 3: Connection locks across awaits

**Files:**
- Create: `src/logout-ownership.ts`
- Modify: `src/commands/{start,service,logout,login}.ts`
- Test: `test/cli-connections.test.ts`, `test/start.test.ts`, `test/service-control.test.ts`

**Interfaces:**
- Consumes: `withStateLock` internals (`state.ts`), `currentBootId()` (`boot-id.ts`), Task 2's record.
- Produces: `withLogoutOwner<T>(target: { machineDir: string; deviceId: string }, run: (owner: LogoutOwner) => Promise<T>): Promise<T>` (callers holding a connection directory use `machineDirOfConnection`); `interface LogoutOwner { target; record(): OperationRecord | undefined; update(change): OperationRecord; acquireRuntime(waitMs?: number): Promise<RuntimeOwner> }` (default wait 5 s, then `ConnectionBusy`); `RuntimeOwner.update(change)`, `RuntimeOwner.release(): void`. Lock files `device/locks/<id>.{mutation,runtime}` hold `{pid, bootId, startedAt}`; contention throws `ConnectionBusy` with a retry message. `state.ts` exports its create/takeover helpers for reuse.

- [ ] **Step 1: Write failing tests** `logout ownership`: hold the mutation lock across an injected await and assert concurrent logout, `start` registration, `service restart` and login write each throw `ConnectionBusy` with no manager, signal, fetch or file effect; a sibling connection proceeds. `a dead holder's lock is taken over` (pid not alive) and `a previous boot's lock is taken over`; `a live holder is never taken over by age` (clock +1 h); `a reused pid does not hold the lock` (injected `psLookup` returns another start time); `a holder that lost its lock stops before writing`. `acquireRuntime waits for the previous run's release` and throws `ConnectionBusy` after `waitMs`.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/device/test/cli-connections.test.ts packages/device/test/start.test.ts packages/device/test/service-control.test.ts -t 'logout ownership|taken over|reused pid|lost its lock|acquireRuntime'` — FAIL.
- [ ] **Step 3: Implement** `logout-ownership.ts` on the `withStateLock` create/takeover code, async-held; wire `start` (mutation then runtime before PID file, control socket or session construction; runtime held through final writes and PID removal), `service` and `login` (mutation before any target mutation). Nested uninstall receives the caller's owner.
- [ ] **Step 4: Run Step 2** — PASS.
- [ ] **Step 5: Commit** `feat(device): hold connection ownership across logout and start`.

### Task 4: Runs, reconciliation before dispatch, confirmation and the cold reader

**Files:**
- Create: `src/logout-confirmation.ts`, `src/logout-evidence.ts`
- Modify: `src/commands/start.ts`, `src/cli.ts`, `src/staged-connect.ts`, `src/staged-device.ts`, `src/staged-session.ts`
- Test: `test/start.test.ts`, `test/staged-device.test.ts`, `test/staged-session.test.ts`, `test/operation-supervisor.test.ts`

**Interfaces:**
- Consumes: Tasks 2–3.
- Produces: `recoverLeftovers(machineDir: string, deviceId: string): Promise<"reconciled" | { failed: string[] }>` (extracted from `createStagedDevice`, which now calls it); `beginRun(owner: LogoutOwner, rt: RuntimeOwner): Promise<RunHandle>`; `finishRun(run: RunHandle, failures: readonly unknown[]): Promise<void>` (re-reads and reapplies on a moved revision); `readConfirmation(owner: LogoutOwner): Confirmation | undefined`; `inspectLogout(machineDir: string, pin: CredentialPin, record: OperationRecord | "absent" | "unreadable"): { outstanding: { item: string; settleable: boolean }[]; indeterminate: string[] }`; `start` option `settleOnly: boolean`.

- [ ] **Step 1: Write failing tests:**
  - `start reconciles a crashed run before ready`: record `running` with a dead PID plus journal entries for one running command, one sandbox and one host launch; assert the session's ready callback runs after `reconciled` is written, each item ends stopped or lost, and launch spies are called 0 times for them (no replay).
  - `start settles only while logout or re-login is open`: record `logout.phase = "pending"` (and separately `relogin` set); the session reports pending items, `dispatch` spies are called 0 times, then the program exits — nonzero naming `capybara-device logout` when run directly, 0 under a manager (`cli.ts` managed path).
  - `a record-less connection is reconciled`: journals present, no record; `start` runs `recoverLeftovers`, writes a `reconciled` run, then a new run.
  - `recovery failure dispatches nothing`: `recoverLeftovers` returns `failed`; `start` prints the existing "Cannot verify this device or recover its command journal" line and constructs no session.
  - `finishRun keeps running on a cleanup failure`: a failing sandbox disposal leaves `run.state === "running"` and `readConfirmation` undefined.
  - `confirmation needs settled stores`: `stopped` record with a pending stop tag left in placements gives `inspectLogout(...).outstanding.length > 0`.
  - `no record and no stores is first use` (`readConfirmation` returns `{ unused: true }`).
  - `owed items survive a crash at each write`: `crashAt` before and after each pending-stop, debt and receipt write; reopen and assert each acknowledged item is present.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/device/test/start.test.ts packages/device/test/staged-device.test.ts packages/device/test/operation-supervisor.test.ts -t 'reconciles a crashed|settles only|record-less|recovery failure|keeps running|settled stores|first use|survive a crash'` — FAIL.
- [ ] **Step 3: Implement** `start` order per spec (mark `crashed`, `recoverLeftovers`, then either `beginRun` or settle-only when `logout`/`relogin` is open). Settle-only reuses the staged session with dispatch admission closed and exits after its reports are acknowledged. `finishRun` writes `stopped` only after `staged-connect`/`staged-device` disposal reports no failures and `cancel-pending` is absent. `inspectLogout` reads with `O_NOFOLLOW`, no writes.
- [ ] **Step 4: Run Step 2** — PASS; then the three files whole.
- [ ] **Step 5: Commit** `feat(device): reconcile crashed runs before dispatch and confirm settled stops`.

### Task 5: Logout phases, both gates and resume

**Files:**
- Modify: `src/commands/logout.ts`, `src/cli.ts`, `src/api.ts` (classify offline), `src/logout-ownership.ts`
- Test: `test/cli-connections.test.ts`, `test/login.test.ts`

**Interfaces:**
- Consumes: Tasks 1–4.
- Produces: `checkLogout(owner: LogoutOwner, pin: CredentialPin, phase: "giveUp" | "unlink"): void` (throws `LogoutBlocked` listing unconfirmed local work and items to report separately); `logout --cancel` in `cli.ts`; `giveUp(pin: CredentialPin, cred: Credential, fetchFn: FetchFn): Promise<"acknowledged" | "offline" | "failed">`; `unlinkPinned(dir: string, pin: CredentialPin): "removed" | "changed" | "absent"`; `finalizeRemoval(owner: LogoutOwner): Promise<void>`. Exit codes unchanged (0 success, 1 refused or failed).

- [ ] **Step 1: Write failing tests** (`logout phases`):
  - For each crash point (after `pending`, after stop, after `stopped`, after `giveUpSent` before fetch, after fetch before `givenUp`, after `unlinking` before unlink, after unlink before `done`), rerun logout: final state `done`, credential removed once, every fetch call carries the pinned secret, no fetch after `givenUp`.
  - `known or possible /8 dependency keeps the credential`: run twice with the deployment unreachable, `fetch` 0 calls, bytes equal; then with the fake kernel's settlement challenge answered by the settle-only session, logout completes.
  - `logout --cancel` before `giveUpSent` clears `logout` and ordinary `start` dispatches; after `giveUpSent` it is refused.
  - `dependency appears between gates`: gate 2 fails; no unlink, no second request, nonzero.
  - `replaced credential is not removed`: swap the file (same bytes, new inode) after `givenUp`; `unlinkPinned` returns `changed`, file stays, nonzero.
  - `unreachable deployment` (ECONNREFUSED before send) logs out with the Devices warning; `reset after send` keeps the credential.
  - `login refuses while logout is open`; `logout refuses while a re-login operation is open` (record with `relogin` set).
  - `stale-token 2xx` is recorded as `acknowledged` and never used to identify a successor.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/device/test/cli-connections.test.ts packages/device/test/login.test.ts -t 'logout phases|dependency|cancel|replaced credential|unreachable|reset after send|refuses while'` — FAIL.
- [ ] **Step 3: Implement** the phase walk in `logout.ts` per spec, each phase write before its effect; `api.ts` reports `offline` only for `ECONNREFUSED`/`ENOTFOUND` raised before the request is written, anything else `failed`. `unlinkPinned` compares `dev`/`ino`/hash immediately before `unlink`, then syncs the parent.
- [ ] **Step 4: Run Step 2** — PASS; then `pnpm exec vitest run packages/device/test`.
- [ ] **Step 5: Commit** `feat(device): log out through durable phases and two gates`.

### Task 6: Join re-login and verify on real hosts

**Files:**
- Modify: `docs/deploy/device-grants-cutover.md` only if user-visible logout wording changed; `.changeset/<name>.md`
- Test: as re-login Task 5 lists; no new test files

**Interfaces:**
- Consumes: everything above; re-login Tasks 4–5 on the same branch.

- [ ] **Step 1:** Rebase on the re-login branch; confirm `selectCredential` is its generation selector and the `relogin` field is its operation; run `pnpm exec vitest run packages/device/test` — PASS. Run `pnpm verify --fast`.
- [ ] **Step 2: Real hosts**, temporary `HOME` (`export HOME=$(mktemp -d)`), a local dev stack deployment, this Mac and one of the temporary Linux hosts the coordinator names (never prod or dev): `login`, `start` as a managed service, run a long command, `kill -9` the PID from the temporary HOME's PID file only, let the manager restart it (the command is reported lost, not rerun), `logout` (credential gone, device shows logged out). Repeat with `kill -9` of `logout` after give-up and rerun it. Confirm the launchd or systemd unit of that connection is gone, then remove the temporary `HOME`. No `pkill`, no touching other services or the real `top.capybara.device.*` agents.
- [ ] **Step 3 (coordinator only):** ask the coordinator to schedule the Mac reboot case (maintainer reboots by hand): reboot with a run open, then `start` reconciles before ready.
- [ ] **Step 4:** Add a `@capybara-hq/device` changeset; commit `feat(device): crash-safe logout and restart reconciliation`.
