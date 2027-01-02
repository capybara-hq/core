import type { LocalRestartHint, LocalRestartKernelFrame } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { readRestartCancellation } from "../../device-access/restart/cancellation.js";
import { issueRestartDelivery, readRestartDelivery } from "../../device-access/restart/delivery.js";
import {
  issueRestartProbe,
  type RestartLink,
  readRestartConfirmation,
  readRestartProbe,
} from "../../device-access/restart/probe.js";
import { acceptRestartProbe, type RestartProofHost } from "../../device-access/restart/proof.js";
import type { Recheck } from "../../device-access/restart/recheck-fence.js";
import { currentScope, withOrgScope } from "../../infra/database/org-scope.js";
import { currentStore, type TransactionHost } from "../../infra/database/transaction-host.js";

interface RestartSocketBinding {
  readonly link: RestartLink;
  readonly epoch: string;
  readonly revision: number;
  readonly programRunId: string;
  readonly pin: string;
  live(): boolean;
  publishCancel?(
    frame: Extract<LocalRestartKernelFrame, { type: "restart.cancel" }>,
    sendBy: number,
  ): Promise<boolean>;
  publish(
    probe:
      | NonNullable<Awaited<ReturnType<typeof readRestartProbe | typeof readRestartDelivery>>>
      | NonNullable<Awaited<ReturnType<typeof readRestartConfirmation>>>["frame"],
    sendBy: number,
  ): Promise<boolean>;
}
export type RestartGatewayHost = RestartProofHost & { transactions: TransactionHost };

// Gateway entry only. Never inherit a caller's uncommitted intent or switch
// an existing tenant scope. The authenticated socket supplies the owner.
function admitted(binding: RestartSocketBinding) {
  const scope = currentScope();
  return (
    !currentStore() &&
    (!scope || (scope.kind === "org" && scope.orgId === binding.link.orgId)) &&
    binding.live()
  );
}

// Repeated inside each transaction, including after the projection acquired
// enrollment locks. Reads never acquire a second set of locks.
function checkedLink(host: RestartGatewayHost, binding: RestartSocketBinding): RestartLink {
  const { link, programRunId, epoch, revision, pin } = binding;
  return {
    ...link,
    current: async () => {
      if (!binding.live()) return false;
      const machine = await host.db.db
        .selectFrom("device_machines")
        .select("id")
        .where("org_id", "=", link.orgId)
        .where("device_id", "=", link.deviceId)
        .where("account_id", "=", link.accountId)
        .where("id", "=", link.machineId)
        .where("program_run_id", "=", programRunId)
        .where("boot_id", "=", link.bootId)
        .where("debt_commitment", "=", pin)
        .where("debt_key_unavailable", "=", false)
        .where("consent_revision", "=", revision)
        .where(sql<boolean>`consent->>'epoch'=${epoch}`)
        .where("revoked_at", "is", null)
        .executeTakeFirst();
      return !!machine && link.current();
    },
  };
}

/** Called for a committed intent by its gateway holder. Reconstruct from the
 * committed lease before sending. A send failure leaves a bounded open attempt
 * for the next dispatch to fence. Sending is never evidence of preparation. */
async function sendRestartProbe(
  host: RestartGatewayHost,
  binding: RestartSocketBinding,
  snapshotId: string,
  phase: "prepare" | "observe",
  retry?: Recheck,
) {
  if (!admitted(binding)) return false;
  const link = checkedLink(host, binding);
  return withOrgScope(link.orgId, async () => {
    const start = performance.now();
    const issued = await host.transactions.run(() =>
      issueRestartProbe(host, link, snapshotId, phase, retry),
    );
    if (!issued) return false;
    const probe = await host.transactions.run(() =>
      readRestartProbe(host, link, snapshotId, issued.attempt),
    );
    if (!probe || probe.phase !== phase || currentStore()) return false;
    return binding.publish(probe, start + (probe.deadline - probe.issuedAt));
  });
}

/** Raw bounded frame from this connection only. Never decode a provider event
 * as proof. Report success only once the consuming transaction commits. */
async function receiveRestartProof(
  host: RestartGatewayHost,
  binding: RestartSocketBinding,
  wire: Uint8Array,
) {
  if (!admitted(binding)) return false;
  const link = checkedLink(host, binding);
  return withOrgScope(link.orgId, () =>
    host.transactions.run(() => acceptRestartProbe(host, link, wire, binding.live)),
  );
}

// Keep the transport private. Callers can request a specific committed
// snapshot but cannot supply a challenge or its wire representation.
export function restartChannel(binding: RestartSocketBinding) {
  let hint: LocalRestartHint | undefined;
  const link = Object.freeze({
    ...binding.link,
    get hint() {
      return hint;
    },
  });
  binding = { ...binding, link };
  return Object.freeze({
    link,
    offer(value: LocalRestartHint) {
      if (hint || !binding.live()) return false;
      hint = Object.freeze({ ...value });
      return true;
    },
    live: binding.live,
    cancel: async (host: RestartGatewayHost, snapshotId: string) => {
      if (!admitted(binding) || !binding.publishCancel) return false;
      const link = checkedLink(host, binding);
      return withOrgScope(link.orgId, async () => {
        const start = performance.now();
        const result = await host.transactions.run(() =>
          readRestartCancellation(host, link, snapshotId, binding.pin, binding.epoch),
        );
        if (!result || currentStore() || !binding.publishCancel || !binding.live()) return false;
        return binding.publishCancel(result.frame, start + result.remaining);
      });
    },
    send: (
      host: RestartGatewayHost,
      snapshotId: string,
      phase: "prepare" | "observe",
      retry?: Recheck,
    ) => sendRestartProbe(host, binding, snapshotId, phase, retry),
    deliver: async (host: RestartGatewayHost, snapshotId: string, decisionId: string) => {
      if (!admitted(binding)) return false;
      const link = checkedLink(host, binding);
      return withOrgScope(link.orgId, async () => {
        const start = performance.now();
        const attempt = await host.transactions.run(() =>
          issueRestartDelivery(host, link, snapshotId, decisionId),
        );
        if (!attempt) return false;
        const frame = await host.transactions.run(() =>
          readRestartDelivery(host, link, snapshotId, decisionId, attempt),
        );
        if (!frame || currentStore()) return false;
        return binding.publish(frame, start + (frame.deadline - frame.issuedAt));
      });
    },
    confirm: async (host: RestartGatewayHost, snapshotId: string, attempt: string) => {
      if (!admitted(binding)) return false;
      const link = checkedLink(host, binding);
      return withOrgScope(link.orgId, async () => {
        const result = await host.transactions.run(() =>
          readRestartConfirmation(host, link, snapshotId, attempt),
        );
        if (!result || currentStore()) return false;
        return binding.publish(result.frame, result.sendBy);
      });
    },
    receive: (host: RestartGatewayHost, wire: Uint8Array) =>
      receiveRestartProof(host, binding, wire),
  });
}
