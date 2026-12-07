import { randomUUID } from "node:crypto";
import { ExtensionPermissionError } from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import { RegistrationWithdrawnError } from "../../src/extensions/inflight.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import type { UiPlatformTarget } from "../../src/ui/views.js";
import { REVOCATION_FIXTURE, startRevocationReplicas } from "../helpers/revocation-replicas.js";
import { gate } from "../helpers/runs.js";

/**
 * Plan task 1.5c: withdrawing a revoked registration aborts only its own in-flight work. On a
 * sibling that dropped the fan-out hint (only the grant epoch reaches it), one tool key and one
 * route key are revoked while a call of each, and of an unaffected tool and route, is in flight:
 * the revoked tool call and route request end within 5 s, the unaffected ones keep running and
 * finish normally. Every handler ignores its signal, so only the kernel can end them.
 */
it("aborts only the in-flight calls of the revoked tool and route within 5 s", async () => {
  const r = await startRevocationReplicas({ inflight: true });
  const started = new Set<string>();
  const signals = new Map<string, AbortSignal>();
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  globalThis.__revocationInflight = {
    release,
    released,
    started: (tool) => started.add(tool),
    streaming: (path, signal) => signals.set(path, signal),
  };
  const streams: ReadableStreamDefaultReader<Uint8Array>[] = [];
  try {
    const toolKey = (name: string) => `permissions.tools:${name}`;
    const routeKey = r.keys.find(
      (k) => k.startsWith("permissions.http") && k.endsWith(" /stream-revoked"),
    );
    if (routeKey === undefined) throw new Error("The fixture declares the revoked route");
    expect(r.keys).toContain(toolKey("blocked_revoked"));

    // a call of each tool through the sibling's tool registry (the instance's in-flight tracker)
    const call = (name: string) => {
      const handler = r.siblingTools.handler({ kind: "plugin", plugin: REVOCATION_FIXTURE, name });
      if (handler === undefined) throw new Error(`The sibling serves ${name}`);
      const p = handler({}, { signal: new AbortController().signal } as never);
      p.catch(() => {});
      return p;
    };
    const revokedCall = call("blocked_revoked");
    const keptCall = call("blocked_kept");
    // a request of each streaming route on the sibling, its first chunk read
    const open = async (path: string) => {
      const res = await fetch(`${r.siblingUrl}/plugins/${REVOCATION_FIXTURE}${path}`);
      expect(res.status).toBe(200);
      const reader = res.body?.getReader();
      if (!reader) throw new Error("A streaming response has a body");
      streams.push(reader);
      expect((await reader.read()).done).toBe(false);
      return reader;
    };
    const revokedStream = await open("/stream-revoked");
    const keptStream = await open("/stream-kept");
    await expect.poll(() => started.size).toBe(2);
    let revokedEnded = false;
    void (async () => {
      try {
        while (!(await revokedStream.read()).done) {}
      } catch {
        // the connection was closed
      }
      revokedEnded = true;
    })();
    const callSettled = { revoked: false };
    void revokedCall.then(
      () => {
        callSettled.revoked = true;
      },
      () => {
        callSettled.revoked = true;
      },
    );

    const revokedAt = performance.now();
    await r.revocations.revokeKeys(r.revision, [toolKey("blocked_revoked"), routeKey], {
      accountId: null,
    });
    await expect
      .poll(() => callSettled.revoked && revokedEnded, { timeout: 5_000, interval: 50 })
      .toBe(true);
    expect(performance.now() - revokedAt).toBeLessThan(5_000);
    await expect(revokedCall).rejects.toBeInstanceOf(RegistrationWithdrawnError);
    expect(signals.get("/stream-revoked")?.aborted).toBe(true);

    // the unaffected route and tool are still in flight: the stream keeps delivering
    expect(signals.get("/stream-kept")?.aborted).toBe(false);
    expect((await keptStream.read()).done).toBe(false);
    expect(r.sibling.tools().some((t) => t.spec.name === "blocked_kept")).toBe(true);
    expect(r.sibling.tools().some((t) => t.spec.name === "blocked_revoked")).toBe(false);
    release();
    await expect(keptCall).resolves.toMatchObject({
      content: [{ type: "text", text: "blocked_kept" }],
    });
    expect((await keptStream.read()).done).toBe(false);
  } finally {
    release();
    await Promise.all(streams.map((s) => s.cancel().catch(() => {})));
    globalThis.__revocationInflight = undefined;
    await r.close();
  }
});

it("withdraws only the named setup checks, UI operations and service deliveries on the sibling", async () => {
  const r = await startRevocationReplicas({ extendedInflight: true });
  const release = gate();
  const releaseUnloaded = gate();
  const started = new Map<string, AbortSignal | undefined>();
  const settled = new Set<string>();
  const finished = new Set<string>();
  const hostRequestDone = gate();
  let hostRequestError: unknown;
  globalThis.__revocationCalls = {
    hold(id, signal) {
      started.set(id, signal);
      return id === "check:check-unloaded" ? releaseUnloaded.promise : release.promise;
    },
    hostRequest(error) {
      hostRequestError = error;
      hostRequestDone.open();
    },
    serviceFinished(service) {
      finished.add(service);
    },
  };
  const watch = <T>(id: string, promise: Promise<T>) => {
    void promise.then(
      () => settled.add(id),
      () => settled.add(id),
    );
    return promise;
  };

  try {
    const { account } = await r.adminSession();
    const deviceId = randomUUID();
    const devices = ["svc-revoked", "svc-kept"].map((service) => ({
      orgId: r.orgId,
      extension: REVOCATION_FIXTURE,
      deviceId,
      service,
    }));
    const events = () =>
      r.db
        .selectFrom("device_service_events")
        .select(["service", "delivered_at"])
        .where("org_id", "=", r.orgId)
        .where("device_id", "=", deviceId)
        .orderBy("service")
        .execute();
    const cursor = (service: string) =>
      r.db
        .selectFrom("device_service_event_cursors")
        .select("delivered_seq")
        .where("org_id", "=", r.orgId)
        .where("device_id", "=", deviceId)
        .where("service", "=", service)
        .executeTakeFirst();

    await withOrgScope(r.orgId, async () => {
      await r.db
        .insertInto("devices")
        .values({
          id: deviceId,
          org_id: r.orgId,
          owner_kind: "personal",
          owner_account_id: account.id,
        })
        .execute();
      await r.db
        .insertInto("device_service_events")
        .values(
          devices.map((event) => ({
            org_id: event.orgId,
            device_id: event.deviceId,
            extension: event.extension,
            service: event.service,
            seq: 1,
            body: Buffer.from("probe"),
          })),
        )
        .execute();
    });
    const target = (id: string): UiPlatformTarget => ({
      scope: "platform",
      id,
      accountId: account.id,
      plugin: REVOCATION_FIXTURE,
      locale: "en",
    });
    const checks = ["check-revoked", "check-kept"].map((id) =>
      watch(`check:${id}`, r.runSiblingCheck(account.id, id)),
    );
    const deliver = (data: (typeof devices)[number]) =>
      withOrgScope(r.orgId, () =>
        r.siblingServiceEvents.deliver(data, new AbortController().signal),
      );
    const deliveries = devices.map((data) => watch(`service:${data.service}`, deliver(data)));
    await expect.poll(() => started.size).toBe(4);

    const render = (id: string) => watch(`view:${id}`, r.siblingViews.render(target(id)));
    const revokedView = render("view-revoked");
    const removedBoard = render("removed-board");
    const actions = ["board", "removed-board"].map((id) =>
      watch(`action:${id}`, r.siblingViews.act(target(id), { actionId: "run" })),
    );
    const queries = ["board", "removed-board"].map((id) =>
      watch(`query:${id}`, r.siblingViews.query(target(id), { query: "run" })),
    );
    await expect.poll(() => started.size).toBe(10);

    const keys = {
      "check:check-revoked": "setup.check:check-revoked",
      "view:view-revoked": "ui.view:view-revoked",
      "action:board": "ui.action:board",
      "query:board": "ui.query:board",
      "view:removed-board": "ui.component:removed-board",
      "action:removed-board": "ui.component:removed-board",
      "query:removed-board": "ui.component:removed-board",
      "service:svc-revoked": "permissions.deviceaccess.host:svc-revoked",
    };
    const revoked = [...new Set(Object.values(keys))];
    expect(r.grantKeys).toEqual(expect.arrayContaining(revoked));
    const instance = r.sibling.current(REVOCATION_FIXTURE);
    // Start retained renders last so their normal deadline does not overlap the other entry barriers.
    const keptView = render("view-kept");
    const keptBoard = render("board");
    await expect.poll(() => started.size).toBe(12);
    expect(settled.size).toBe(0);
    const revokedAt = performance.now();
    await r.revocations.revokeKeys(r.revision, revoked, { accountId: null });
    const affected = Object.keys(keys).sort();
    await expect
      .poll(() => [...settled].sort(), { timeout: 5_000, interval: 50 })
      .toEqual(affected);
    expect(settled.has("view:view-kept")).toBe(false);
    expect(settled.has("view:board")).toBe(false);
    expect(performance.now() - revokedAt).toBeLessThan(5_000);
    expect(r.dropped).toHaveBeenCalled();
    expect(r.sibling.current(REVOCATION_FIXTURE)).toBe(instance);
    for (const [id, key] of Object.entries(keys)) {
      if (id.startsWith("service:")) continue;
      expect(started.get(id)?.reason).toBeInstanceOf(RegistrationWithdrawnError);
      expect(started.get(id)?.reason).toMatchObject({ key });
    }
    for (const id of ["check:check-kept", "view:view-kept", "view:board"]) {
      expect(started.get(id)?.aborted).toBe(false);
    }
    expect(finished.size).toBe(0);
    release.open();

    await expect(checks[0]).resolves.toMatchObject({
      status: "unknown",
      reason: { en: "The permission for this check was revoked while it was running." },
    });
    await expect(checks[1]).resolves.toMatchObject({ status: "ok" });
    await expect(r.siblingCheckStates(account.id)).resolves.toMatchObject({
      "check-revoked": { status: "not_run" },
      "check-kept": { status: "ok" },
    });
    await expect(revokedView).rejects.toMatchObject({ code: "ui.not_found" });
    await expect(keptView).resolves.toEqual({ blocks: [] });
    await expect(keptBoard).resolves.toEqual({ blocks: [] });
    await expect(removedBoard).rejects.toMatchObject({ code: "ui.not_found" });
    for (const action of actions)
      await expect(action).rejects.toMatchObject({ code: "ui.not_found" });
    for (const query of queries)
      await expect(query).rejects.toMatchObject({ code: "ui.query_not_found" });
    await expect(deliveries[0]).rejects.toMatchObject({
      name: "RegistrationWithdrawnError",
      key: keys["service:svc-revoked"],
    });
    await expect(deliveries[1]).resolves.toBeUndefined();
    await hostRequestDone.promise;
    expect(hostRequestError).toBeInstanceOf(ExtensionPermissionError);
    expect(hostRequestError).toMatchObject({
      message: expect.stringContaining(`the platform revoked ${keys["service:svc-revoked"]}`),
    });

    await withOrgScope(r.orgId, async () => {
      expect(await cursor("svc-revoked")).toBeUndefined();
      expect(await cursor("svc-kept")).toEqual({ delivered_seq: "1" });
      expect(await events()).toEqual([
        { service: "svc-kept", delivered_at: expect.any(Date) },
        { service: "svc-revoked", delivered_at: null },
      ]);
    });
    await expect(r.siblingViews.render(target("view-revoked"))).rejects.toMatchObject({
      code: "ui.not_found",
    });
    await expect(r.siblingViews.act(target("board"), { actionId: "run" })).rejects.toMatchObject({
      code: "ui.not_found",
    });
    await expect(r.siblingViews.query(target("board"), { query: "run" })).rejects.toMatchObject({
      code: "ui.query_not_found",
    });
    const retry = devices[0];
    if (!retry) throw new Error("The fixture has a revoked service event");
    await deliver(retry);
    await withOrgScope(r.orgId, async () => {
      expect(await cursor("svc-revoked")).toEqual({ delivered_seq: "1" });
    });

    const unloadedCheck = watch(
      "check:check-unloaded",
      r.runSiblingCheck(account.id, "check-unloaded"),
    );
    await expect.poll(() => started.has("check:check-unloaded")).toBe(true);
    await r.sibling.unload(REVOCATION_FIXTURE, { drainMs: 0 });
    await expect(unloadedCheck).resolves.toMatchObject({
      status: "unknown",
      reason: {
        en: `The ${REVOCATION_FIXTURE} plugin is not running on this server right now; retry later.`,
      },
    });
    await expect(r.siblingCheckStates(account.id)).resolves.toMatchObject({
      "check-unloaded": { status: "not_run" },
    });
  } finally {
    release.open();
    releaseUnloaded.open();
    globalThis.__revocationCalls = undefined;
    await r.close();
  }
});
