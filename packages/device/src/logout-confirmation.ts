import { randomUUID } from "node:crypto";
import { currentBootId } from "./boot-id.js";
import { connectionDir } from "./connections.js";
import { hasStores, inspectStores } from "./logout-evidence.js";
import type { LogoutOwner, OwnershipTarget, RuntimeOwner } from "./logout-ownership.js";
import { type OperationRecord, type RunRecord, readOperations } from "./operations.js";
import { Placements } from "./services/placements.js";
import { recoverPlacementStops } from "./services/supervisor/host.js";
import type { StagedDevice } from "./staged-device.js";
import { type Credential, deviceDir, selectCredential } from "./state.js";

/** What confirms a connection's work stopped: a settled run, or a connection never used. */
export type Confirmation = { run: RunRecord } | { unused: true };

/** Whether an open logout or re-login closes ordinary dispatch. */
export function operationOpen(r: OperationRecord | undefined): boolean {
  return (r?.logout !== undefined && r.logout.phase !== "done") || r?.relogin !== undefined;
}

/**
 * Whether the previous run must be reconciled before new work: an unreadable record, no run while
 * the connection holds stores (a connection from before the record), or a run that never wrote its
 * stop. Called under the
 * runtime lock, so a `running` run belongs to a process that is gone.
 */
export function needsReconcile(
  raw: OperationRecord | "absent" | "unreadable",
  stores: boolean,
): boolean {
  if (raw === "unreadable") return true;
  const run = raw === "absent" ? undefined : raw.run;
  if (run === undefined) return stores;
  return run.state === "running" || run.state === "crashed";
}

/** With the runtime lock held, reconcile only known exited placements. Never start a service. */
export function recoverLogoutReceipts({ machineDir, deviceId }: OwnershipTarget) {
  const inspect = () => inspectStores(machineDir, deviceId, readOperations(machineDir, deviceId));
  const initial = inspect();
  const names = new Set(
    initial.outstanding.flatMap((o) => (o.receiptService ? [o.receiptService] : [])),
  );
  if (!names.size) return initial;
  const placements = new Placements(deviceDir(machineDir, deviceId));
  for (const name of names) {
    try {
      recoverPlacementStops(placements, name);
    } catch {
      // A partial recovery can still settle other trees. The cold reader lists the rest.
    }
  }
  return inspect();
}

export function receiptAdvice(deviceId: string): string {
  return [
    "No running host service is recorded for this placement. Reconnecting alone cannot produce a missing receipt.",
    `Keep the local records. Retry capybara-device logout -c ${deviceId} if the original receipt becomes available, or ask your administrator for help.`,
    `If you want to keep using this connection, cancel before credential give-up with capybara-device logout --cancel -c ${deviceId}.`,
    "Cancelling permits ordinary start again. It does not clear the stop debt, restart services or guarantee that the deployment will allow the same placement.",
  ].join("\n");
}

/** A run of `start` this process owns. */
export interface RunHandle {
  id: string;
  runtime: RuntimeOwner;
  target: OwnershipTarget;
}

/**
 * Records a new run, unless a logout or re-login opened meanwhile (checked in the same record
 * update): then undefined, and the caller settles only.
 */
export async function beginRun(
  owner: Pick<LogoutOwner, "target">,
  rt: RuntimeOwner,
  pid: number = process.pid,
): Promise<RunHandle | undefined> {
  const id = randomUUID();
  let opened = false;
  rt.update((r) => {
    const base = r ?? { revision: 0 };
    opened = operationOpen(r);
    if (opened) return base;
    return {
      ...base,
      run: {
        id,
        pid,
        bootId: currentBootId() ?? "",
        startedAt: new Date().toISOString(),
        state: "running",
      },
    };
  });
  return opened ? undefined : { id, runtime: rt, target: owner.target };
}

/**
 * Writes the run `stopped` once every owner finished: no cleanup failure and no unconfirmed stop
 * in the journal. Otherwise the run stays `running`, which the next owner treats as crashed.
 */
export async function finishRun(run: RunHandle, failures: readonly unknown[]): Promise<void> {
  if (failures.length > 0) return;
  const { machineDir, deviceId } = run.target;
  const unconfirmed = inspectStores(
    machineDir,
    deviceId,
    readOperations(machineDir, deviceId),
  ).outstanding.filter((o) => !o.settleable);
  if (unconfirmed.length > 0) return;
  run.runtime.update((r) => {
    const base = r ?? { revision: 0 };
    if (base.run?.id !== run.id) return base;
    return { ...base, run: { ...base.run, state: "stopped" } };
  });
}

/**
 * The confirmation that the connection's work stopped: a `stopped` or `reconciled` run whose
 * stores the cold reader also finds settled, or a connection never used (no run and no stores).
 * `revoked`: the deployment refused the credential for good, so items only owed as reports to it
 * do not count.
 */
export function readConfirmation(
  owner: Pick<LogoutOwner, "target">,
  opts: { revoked?: boolean } = {},
): Confirmation | undefined {
  const { machineDir, deviceId } = owner.target;
  const raw = readOperations(machineDir, deviceId);
  if (raw === "unreadable") return undefined;
  const run = raw === "absent" ? undefined : raw.run;
  if (run === undefined) return hasStores(machineDir, deviceId) ? undefined : { unused: true };
  if (run.state !== "stopped" && run.state !== "reconciled") return undefined;
  const found = inspectStores(machineDir, deviceId, raw);
  // a credential the deployment revoked for good owes it no report any more
  const owed = found.outstanding.filter((o) => !(opts.revoked && o.reportOnly));
  return owed.length === 0 && found.indeterminate.length === 0 ? { run } : undefined;
}

/** Marks a run that never wrote its stop as crashed (before its leftovers are recovered). */
export function markCrashed(rt: RuntimeOwner): void {
  rt.update((r) => {
    const base = r ?? { revision: 0 };
    if (base.run?.state !== "running") return base;
    return { ...base, run: { ...base.run, state: "crashed" } };
  });
}

/** Writes the previous run reconciled: its leftovers were stopped or settled, none restarted. */
export function markReconciled(rt: RuntimeOwner, pid: number = process.pid): void {
  rt.update((r) => {
    const base = r ?? { revision: 0 };
    const run = base.run ?? {
      id: randomUUID(),
      pid,
      bootId: currentBootId() ?? "",
      startedAt: new Date().toISOString(),
      state: "crashed" as const,
    };
    return { ...base, run: { ...run, state: "reconciled" } };
  });
}

/**
 * The local recovery of a previous run, without a session: builds the connection's parts (which
 * recover the command journal, sweep host launches and leftover overlays, and settle each owed item
 * as stopped, exited or lost, re-executing nothing), then releases them.
 */
export async function recoverLeftovers(
  machineDir: string,
  deviceId: string,
  createStaged: (cred: Credential) => Promise<StagedDevice> | StagedDevice,
): Promise<"reconciled" | { failed: string[] }> {
  const selected = selectCredential(connectionDir(machineDir, deviceId));
  if (!("cred" in selected)) return { failed: [`the credential is ${selected.refused}`] };
  let device: StagedDevice;
  try {
    device = await createStaged(selected.cred);
  } catch (e) {
    return { failed: [(e as Error).message] };
  }
  const failed: string[] = [];
  try {
    await device.initialize();
  } catch (e) {
    failed.push((e as Error).message);
  }
  await device.dispose().catch((e: unknown) => failed.push((e as Error).message));
  return failed.length === 0 ? "reconciled" : { failed };
}
