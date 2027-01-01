# Device logout under the accident model

Refs #1556 · Maintainer ruling 2026-12-18 · Supersedes the hostile-model drafts below

## Decision

`capybara-device logout` and crash recovery protect the owner against **accidents**:
crashes, power loss, a killed controller and reboots. Like Claude Code, the device
trusts the program the local user installed and the local account that runs it. A
compromised device is handled by authority the server already holds: its grants,
revocation and the reconnect drain. Nothing here defends against a local adversary.

This spec replaces the unmerged drafts of 2026-12-16 (`device-logout-stop-design`,
`device-logout-ownership-design`, `device-logout-storage-design`, and the plans
`device-logout-stop`, `device-logout-storage`, `device-logout-isolated-ownership`;
worktree branches up to `363595c1f`). None of them reached `main`; they are not merged
and are superseded by this document and its plan. Their failure analysis (which
evidence can confirm a stop, the /8 recovery credential, the logout gates) carries
over where restated below.

### What still holds

1. **Nothing owed is lost.** A pending stop, a debt (`debt-keys.ts`, the operation
   journal, placements), or a receipt (consent, legacy settlement) is durable before
   the effect it guards starts or before its acknowledgement leaves the device. It
   survives a crash, power loss, controller death or reboot.
2. **Stop before clearing.** Logout stops local work and confirms it stopped before it
   gives the credential up or removes it.
3. **Keep the credential while anything is open (backlog M7).** While a stop is
   unconfirmed, a crashed run's work is unreconciled, or the original /8 credential
   may still be needed for settlement, logout keeps the credential byte for byte and
   makes no deployment request.
4. **Reconcile before dispatch.** After any restart, the previous run's leftover work
   is reconciled before the connection accepts new work.
5. **Never replay a start.** A command, sandbox or host launch that was in flight at a
   crash is reconciled (stopped, or reported lost through the existing protocol); it is
   never started again.

### Dropped (maintainer ruling)

- A pre-start OS admission authority covering the eight invocation paths (direct,
  managed launchd or systemd, queued cron, `at`, `KeepAlive`, cold). Every path runs
  the installed `capybara-device start`, and that program checks the operation record
  itself.
- Defence against hostile rollback of local files, loader identity binding, and
  bare-metal disk qualification. Cloud ext4 and APFS are accepted with ordinary
  `fsync` and `rename` durability.
- OS-mediated locks with descriptor transfer. Locks only serialize live processes; the
  durable operation record carries correctness across crashes.

The real-host trial of 2026-12-18 stopped at exactly these dropped gates (no
pre-start authority on macOS or Linux; virtual NVMe not "native ext4"). Nothing it
found affects the requirements that remain.

## Design

Paths are relative to `packages/device/src`.

### Durable writes

`writePrivate` in `state.ts` becomes the one durable write: temporary file, `fsync`,
`rename`, then `fsync` of the directory, **checked**. Newly created parent directories
are synced up to the existing ancestor. On `darwin` and `linux` a failed directory sync
throws instead of being swallowed. A write that throws did not happen as far as the
caller is concerned: it performs no effect that depends on it. Every store that holds
something owed already writes through `writePrivate` (debt keys, legacy settlement,
placements, consent, host launcher records); the operation journal's own writer in
`exec/operation-supervisor.ts` already syncs its directory with a check. A write that
throws after its rename may still be visible, so a caller re-reads before deciding
anything else. No append-only history, hash chain or rollback detection.

### One operation record per connection

`operations.ts` keeps `device/operations/<deviceId>.json` under the machine directory,
outside the credential and device directories, so it survives credential removal. It
holds a monotonic `revision`, the current `run` and the open `logout` attempt:

```ts
interface OperationRecord {
  revision: number;
  run?: { id: string; pid: number; bootId: string; startedAt: string;
          state: "running" | "stopped" | "crashed" | "reconciled" };
  logout?: { id: string; pin: CredentialPin;
             phase: "pending" | "stopped" | "giveUpSent" | "givenUp" | "unlinking" | "done";
             outcome?: "acknowledged" | "offline" };
  relogin?: ReloginOperation; // shape owned by re-login Task 4
}
```

`CredentialPin` is the device ID, deployment, org, credential file `dev`/`ino` and a
SHA-256 of its bytes; no secret. Each update is a read, `revision` compare and
`writePrivate` inside a short synchronous `withStateLock` on the record file, separate
from the two long locks below, so the running program (`run`) and logout (`logout`)
never lose each other's write; a moved revision makes the writer re-read and reapply.

An absent or unreadable record is treated as a crashed run: `start` and `logout` both
reconcile leftovers (below) and then write a fresh record. Connections that exist today
therefore need no migration. First use is "no record and no stores".

### Locks

The long locks reuse `withStateLock`'s mechanism (exclusive create, takeover by rename)
but are held across `await`s and record `{pid, bootId, startedAt}`. A lock whose holder
is dead, whose PID now names a different process (start time from `pid.ts`
`psLookup` differs) or which predates the current boot is taken over at once; age
alone never frees a live holder. A holder checks its lock file's inode before each
record write and stops if it lost the lock. Locks live under the machine directory
(`device/locks/<id>.{mutation,runtime}`). Two locks per connection:

- **mutation** (`withLogoutOwner`) for logout, service changes, login writes and start
  registration;
- **runtime** (`owner.acquireRuntime()`), held by a running program from registration
  through its last write, control shutdown and PID removal. Shutdown never needs the
  mutation lock.

Takeover after a crash is safe because the next owner reads the operation record and
follows the restart rules; the lock never proves that work finished.

### Run lifecycle and reconciliation

Every entry path calls `start`, which under both locks:

1. reads the record; with an open `logout`, refuses to dispatch and points to
   `capybara-device logout` (resuming it);
2. with `run.state` `running` from a dead PID or earlier boot, or an absent record,
   marks it `crashed` and calls `recoverLeftovers(machineDir, deviceId)`. That is the
   local recovery `createStaged` runs today (operation journal recovery, Linux receipt
   sweep, leftover overlays, `mac-orphans`, host placements), extracted so `start` and
   `logout` share it. It stops leftovers and settles each obligation as stopped, exited
   or lost, and re-executes nothing. Pending stops, debts and receipts stay in their
   stores for the session to report. Only full success writes `reconciled`; a failure
   keeps today's "Cannot verify this device or recover its command journal" refusal
   and dispatches nothing;
3. only then records a new `run` (`beginRun`) and lets the session report ready.

With an open logout or re-login operation, `start` runs **settle-only**: it does step 2,
connects, reports lost work, pending stops, debts and receipts and answers a legacy /8
settlement challenge, but admits no new work, then exits. Logout runs the same
settle-only session itself (step 3 below), so items that only a session can clear never
lock the device. Under a service manager the refusal of ordinary dispatch exits 0, as
`cli.ts` does today for deliberate exits, so `KeepAlive` and `Restart=` do not loop;
run directly it exits nonzero.

`finishRun` writes `stopped` after every owner has finished: commands, sandboxes, host
launches and trees settled, final journal writes synced. A cleanup failure leaves the
run `running`, which the next owner treats as crashed. `readConfirmation` returns a
confirmation only for a `stopped` or `reconciled` run whose stores the cold reader
also finds settled, or for a connection never used.

### Logout

Under `withLogoutOwner`:

1. **Pin.** Select the credential through the one selector `selectCredential` and pin
   it. Unreadable or symlinked credentials are kept and refused. A pin mismatch at any
   later step blocks.
2. **Open the attempt.** Write `logout.phase = "pending"` before uninstalling the
   service or stopping the program. From now on `start` refuses to dispatch.
3. **Stop.** Uninstall the managed service (keeping today's systemd pending marker and
   launchd checks) or request the unmanaged program's deliberate stop, then wait for
   the runtime lock for today's five seconds (then exit nonzero, credential kept).
   Reconcile a crashed run with `recoverLeftovers`, then run one settle-only session
   while the deployment is reachable.
4. **Gate 1, before give-up.** `checkLogout(owner, pin, "giveUp")` requires: the pin
   unchanged; `readConfirmation` present; `inspectLogout` reporting nothing outstanding
   and nothing indeterminate; and no known or possible need for the original /8
   credential (`staged-device.ts`, `legacy-settlement.ts`). Any failure keeps the
   credential, makes no request and exits nonzero with "Retry logout after the original
   work has stopped and its evidence is verified.", listing unconfirmed local work and
   items still to report separately. Write `phase = "stopped"`. Before `giveUpSent`,
   `logout --cancel` closes the attempt and reopens ordinary `start`.
5. **Give up.** Write `giveUpSent`, then call the existing endpoint with only the
   pinned URL and secret. Revocation is idempotent at the server (an unknown or revoked
   credential is a 2xx no-op), so a resumed attempt resends with the same pin; never
   with another credential. A reachable error or unknown delivery keeps the credential
   and exits nonzero. Only `ECONNREFUSED` or `ENOTFOUND` before any request byte counts
   as `offline`; logout then proceeds with today's warning that the
   device stays listed until removed in Devices. Write `givenUp` with the outcome.
6. **Gate 2, before unlink.** `checkLogout(owner, pin, "unlink")` again, then write
   `unlinking`, remove the credential only if its `dev`/`ino` and hash still match the
   pin, sync the directory and write `done`. Consent, journals, logs, workspace, prior
   keys and sibling connections stay.

A rerun of `logout` after a crash resumes the open attempt from its phase. An attempt
at `unlinking` with the credential already gone and the parent synced completes to
`done`; it does not infer success from a missing file at an earlier phase. `login`
refuses to write a connection with an open logout, and logout refuses while a
re-login operation is open (the re-login plan's Task 4 checks the same record).

### Cold reader

`inspectLogout(machineDir, pin, record)` reads the stores read-only without following links:
command journal and outcomes, pending stop tags, host placements and launch records,
debt keys and legacy settlement. It returns two lists, `outstanding` and
`indeterminate`; either non-empty blocks both gates. `outstanding` marks which items a
settle-only session can clear. No repair, recovery or writes.

## Re-login dependency

The merged re-login plan (`2026-12-16-device-relogin.md`, Task 4) reuses
`withLogoutOwner`, runtime exclusion, `readConfirmation`, `inspectLogout`, the
generation selector and the conditional unlink, and requires them from "local tasks
1–5". The plan for this spec keeps those names and that numbering: its Tasks 1–5
supply them, and its Task 6 joins re-login Task 5. `selectCredential` starts as the
single credential file; re-login Task 4 extends it to its generation selector without
changing its callers. Both use the same operation record: a re-login operation is a
third open state that blocks logout and ordinary dispatch just as an open logout blocks re-login.
The re-login plan's references move from the superseded `device-logout-stop` plan to
this plan.

## Acceptance

- Kill the process (injected crash) after each phase write and before each effect;
  rerun logout and `start`. No phase is skipped, no start is replayed, the credential
  survives every crash before `unlinking`, and a resumed give-up uses the same pin.
- Fail each `writePrivate` (file write, rename, directory sync): the dependent effect
  does not happen.
- With a known or possible /8 dependency, an unconfirmed stop, or an unreconciled
  crashed run, logout makes zero requests and keeps the credential byte for byte.
- After a crash with in-flight commands, sandboxes and host launches, `start`
  reconciles them before the session reports ready and re-executes none.
- Logout blocked by a /8 dependency or unreported debt completes after its settle-only
  session clears it; `logout --cancel` before give-up reopens `start`.
- Concurrent `finishRun` and the logout `pending` write both survive.
- Pending stops, debts and receipts survive a crash at every write.
- Real hosts, temporary `HOME`: one macOS and one Linux pass of login, start, kill -9,
  restart, logout. A Mac reboot case runs only through the coordinator (the maintainer
  reboots by hand). Release still needs the existing macOS exit evidence of #2078 for
  stop confirmation; this spec adds no new release gate.

## AGENTS.md rules touched

- **Device access / device dependency direction:** `packages/device` still imports only
  `plugin-sdk`; no kernel change.
- **Multi-replica discipline:** none; device-local state only. The server's grants,
  revocation and reconnect drain stay the authority for a compromised device.
- **Tests:** unit tests in existing device test files with temporary roots, injected
  crashes and no fixed sleeps or per-test timeouts; any new OS test joins
  `packages/device/test/os-tests.json`.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- The operation record is new; no reader for earlier drafts or files.

### Amendment (2027-01-01, #2410): final host events

On local stop, close admission and cancel commands and all services together under
the existing ten-second signal. Keep the socket for final host events and their
provider ACKs for at most two more seconds, capped at fourteen seconds from stop.
The supervisor permanently rejects new connections, starts and replacements,
including queued revival, while stop controls, existing stream closure and ACKs
remain available. Disposal checks the same stop result and verifies that no
service is running or starting before the run can be marked stopped. On managed
SIGTERM a stuck program exits nonzero after 18 seconds on macOS or 85 on Linux
for crash recovery. A managed restart with an open logout settles only and exits
normally. Asynchronous launchd shutdown gets 20 seconds before the service command
reports failure, separate from the 10 seconds for startup. A synchronous systemd
job already waits for shutdown. No timeout supplies evidence. The CLI still waits
five seconds for the foreground device.

If numbered frames remain at pending logout, use the existing settle-only path,
preserving service and sequence. Allow up to three seconds for events alone.
Only warn about missing ACKs for outstanding events after connecting.
Failure to deliver an event never blocks offline logout or relaxes either gate.

### Amendment (2027-01-01, #2410): missing local proof

Under runtime exclusion, fence and recheck pending trees of exited or never-launched placements
without a launcher record using the existing unsent and exact-receipt rules. The
cold reader remains read-only. If proof is still missing, identify the service and
tree and retain the credential. Only suggest cancellation before give-up with
a credential that has not been revoked. Report other pending events or debt
first in one settle-only session of at most three seconds, then recheck the
original gates. With no reports to send, return immediately. Unrelated read
errors still block logout without changing the classification of a readable placement.
A settle-only connection cannot produce local proof. Cancelling only reopens ordinary
admission and neither clears debt nor guarantees reuse of the placement.
