import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { EventLog } from "../../src/conversations/event-log.js";
import { hasTitleAuthority } from "../../src/conversations/external/service/title-authority.js";
import { hasSettledTitleAuthority } from "../../src/conversations/external/service/title-postclaim.js";
import type { LocalTitleCandidate } from "../../src/db/kernel-schema.js";
import { mirrorDecision } from "../../src/device-access/host-decisions.js";
import { confirmTree } from "../../src/devices/grant-lifecycle.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import type { TestKernel } from "../helpers/runs.js";
import { localLaunch, observationReservations } from "./action-fixture.js";

export const accepted = JSON.stringify({ outcome: "accepted", launch: true });
export function localTitleFixture(k: TestKernel, orgId: string, accountId: string) {
  const db = k.app.get(KernelDb);
  async function admission() {
    const f = await localLaunch(db, orgId, accountId);
    const { id, modeId, machineId, treeId, turnId, messageId, placement_id: placementId } = f;
    const { deviceId } = f.who;
    const placement = await db
      .selectFrom("device_service_placements")
      .select(["digest", "epoch"])
      .where("placement_id", "=", placementId)
      .executeTakeFirstOrThrow();
    const { reserve } = await observationReservations(
      db,
      k.app.get(OutboxService),
      { orgId, accountId, deviceId, machineId, placementId, instanceId: deviceId, ...placement },
      id,
      modeId,
      f.bindingId,
    );
    const { key, row } = await reserve(treeId);
    const binding = { decisionId: messageId, bindingId: row.bindingId, placementId, treeId };
    const candidate = { accountId, deviceId, modeId, turnId, binding };
    const message = () => db.updateTable("device_host_decisions").where("id", "=", messageId);
    const scope = {
      agent: "claude",
      mode: "manual",
      initiator: "person",
      root: `~/.capybara/workspace/${deviceId}`,
    };
    await message()
      .set({ scope: JSON.stringify(scope), decision: accepted })
      .execute();
    const check = (value: LocalTitleCandidate = candidate) =>
      hasTitleAuthority(db, orgId, id, value);
    const confirm = async () => expect(await confirmTree(db.db, key, 1)).toBe(true);
    return { ...f, message, check, confirm, candidate, reserve, scope };
  }
  async function settledAdmission() {
    const f = await admission();
    const { id, who, treeId, turnId, candidate, confirm } = f;
    await confirm();
    const sealed = { ...candidate, completion: { terminalSeq: 3, messageIds: [randomUUID()] } };
    const conversation = () => db.updateTable("conversations").where("id", "=", id);
    await conversation()
      .set({
        local_title_candidate: JSON.stringify(sealed),
        last_seq: 3,
        title_source: "generated",
      })
      .execute();
    const recheck = (value: LocalTitleCandidate = sealed) =>
      hasSettledTitleAuthority(db, orgId, id, value);
    expect(await recheck()).toBe(false);
    await mirrorDecision(db.db, who, {
      type: "external_turn",
      payload: { state: "ended", treeId, turnId },
    });
    expect(await f.check()).toBe(false);
    expect(await recheck()).toBe(true);
    return { ...f, conversation, recheck, sealed };
  }
  async function claimFixture(fault?: "legacy" | "mode" | "turn" | "fragment" | "missing") {
    const f = await settledAdmission();
    const { id, turnId, modeId, treeId, sealed, conversation } = f;
    const candidate =
      fault === "legacy" ? sealed : { ...sealed, rollout: "first_exchange" as const };
    const key = { orgId, accountId, conversationId: id, turnId };
    const deps = { db, txHost: k.app.get(TransactionHost), eventLog: k.app.get(EventLog) };
    const attempts = async () =>
      (
        await db
          .selectFrom("conversations")
          .select("title_attempts")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).title_attempts;
    await conversation()
      .set({ local_title_candidate: JSON.stringify(candidate), last_seq: 0 })
      .execute();
    await deps.eventLog.append(id, [
      {
        type: "external_user_message",
        payload: {
          messageId: turnId,
          text: `${"😀".repeat(256)}private prompt tail`,
          deliverySeq: 1,
          interrupt: false,
          localAuthority: { modeId: fault === "mode" ? randomUUID() : modeId },
        },
      },
      {
        type: "external_message",
        payload: {
          messageId: fault === "fragment" ? randomUUID() : sealed.completion.messageIds[0],
          role: "assistant",
          text: `${"R".repeat(256)}private response tail`,
        },
      },
      {
        type: "external_turn",
        payload: { state: "ended", treeId, turnId: fault === "turn" ? randomUUID() : turnId },
      },
      {
        type: "external_user_message",
        payload: { messageId: randomUUID(), text: "Later turn", deliverySeq: 2, interrupt: false },
      },
    ]);
    const eventLog: Pick<EventLog, "readAfter"> = {
      async readAfter(...args) {
        const events = await deps.eventLog.readAfter(...args);
        return fault === "missing" ? events.filter((event) => event.seq !== 2) : events;
      },
    };
    return { ...f, key, deps: { ...deps, eventLog }, attempts, candidate };
  }
  return { admission, settledAdmission, claimFixture };
}
