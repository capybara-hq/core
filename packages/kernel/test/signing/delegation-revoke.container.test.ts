import { randomBytes } from "node:crypto";
import { keyFingerprint } from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import type { SigningRequest } from "../../src/signing/signing-requests.service.js";
import { pinTestDeviceKey } from "../helpers/device-signing.js";
import { post, revoked, scene } from "../helpers/revocation-scene.js";
import { waitFor, waitForTerminal } from "../helpers/runs.js";

it.each(["delegation", "key", "switch", "replacement", "concurrent"])(
  "%s revoke kills running commands holding it",
  async (kind) => {
    const s = await scene();
    const base = `/api/v1/orgs/${s.orgId}`;
    const url = `${base}/devices/${s.deviceId}/delegations`;
    const conversationId = s.conversationId;
    await post(s, conversationId, { command: "echo ready", description: "Start device" });
    await waitForTerminal(s.db, conversationId, 1, 30000);
    const res = await s.call(0, "POST", url, { conversationId, kinds: ["outside-sandbox"] });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    const request = res.json.signingRequest as SigningRequest;
    expect(
      (
        await s.call(
          1,
          "POST",
          `${base}/signing-requests/${request.id}/assertion`,
          await s.signing.sign(request.statement),
        )
      ).status,
    ).toBe(204);
    const permissions = `${base}/conversations/${conversationId}/permissions`;
    const { revision, scopeRevision } = (await s.call(0, "GET", permissions)).json;
    expect(
      (
        await s.call(0, "PATCH", permissions, {
          profile: "full-access",
          expectedRevision: revision,
          consentScopeRevision: scopeRevision,
        })
      ).status,
    ).toBe(200);
    await post(s, conversationId, {
      command: "sleep 60",
      description: "Wait",
      sandbox: "escalated",
      justification: "Check revocation",
    });
    const sleeping = await waitFor(
      async () => s.execs.find((x) => x.command === "sleep 60") ?? null,
      30000,
      "delegated command",
    );
    const id = ((await s.call(1, "GET", url)).json.delegations as { id: string }[])[0]?.id;
    if (kind === "switch") {
      const current = (await s.call(1, "GET", permissions)).json;
      expect(
        (
          await s.call(0, "PATCH", permissions, {
            profile: "request-approval",
            expectedRevision: current.revision,
          })
        ).status,
      ).toBe(200);
    } else if (kind === "replacement" || kind === "concurrent") {
      const offers = await Promise.all(
        (kind === "replacement" ? ([0] as const) : ([0, 1] as const)).map(async (replica) => {
          const r = (await s.call(replica, "POST", url, { conversationId, kinds: ["directory"] }))
            .json.signingRequest as SigningRequest;
          return { replica, id: r.id, payload: await s.signing.sign(r.statement) };
        }),
      );
      const results = await Promise.all(
        offers.map(({ replica, id, payload }) =>
          s.call(replica, "POST", `${base}/signing-requests/${id}/assertion`, payload),
        ),
      );
      expect(results.map((r) => r.status).sort()).toEqual(
        kind === "concurrent" ? [204, 409] : [204],
      );
      const live = (await s.call(1, "GET", url)).json.delegations as { id: string }[];
      expect(live).toHaveLength(1);
      expect(offers.map((o) => o.id)).toContain(live[0]?.id);
    } else if (kind === "key") {
      const { orgId, deviceId } = s;
      const row = await s.db
        .selectFrom("device_machines")
        .select(["account_id", "pinned_keys", "keys_revision"])
        .where("device_id", "=", deviceId)
        .executeTakeFirstOrThrow();
      const origin = request.statement.origin;
      const signer = await pinTestDeviceKey(s.db, {
        orgId,
        deviceId,
        accountId: row.account_id,
        origin,
      });
      await s.db
        .updateTable("device_machines")
        .set({
          keys_revision: JSON.stringify(row.keys_revision),
          pinned_keys: JSON.stringify([
            ...(row.pinned_keys ?? []),
            {
              keyId: signer.key.keyId,
              clientName: signer.key.clientName,
              fingerprint: await keyFingerprint(signer.key.publicKeySpki),
            },
          ]),
        })
        .where("device_id", "=", deviceId)
        .execute();
      const issuedAt = Date.now();
      const approval = await signer.sign({
        v: 1,
        origin,
        orgId,
        deviceId,
        keysEpoch: request.statement.keysEpoch,
        issuedAt,
        expiresAt: issuedAt + 600000,
        kind: "key-remove",
        lifetime: "device",
        subject: s.signing.key.keyId,
        nonce: randomBytes(16).toString("base64url"),
      });
      expect(
        (
          await s.call(0, "DELETE", `${base}/signing-keys/${s.signing.key.keyId}`, {
            approvals: [approval],
          })
        ).status,
      ).toBe(204);
    } else expect((await s.call(0, "DELETE", `${url}/${id}`)).status).toBe(204);
    await waitFor(
      async () => revoked.includes(sleeping.scope?.tag ?? ""),
      30000,
      "operation revoked",
    );
    if (kind !== "concurrent" && kind !== "replacement")
      expect((await s.call(1, "GET", url)).json.delegations).toEqual([]);
  },
);
