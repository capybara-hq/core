import { expect, it } from "vitest";
import { RegistrationWithdrawnError } from "../../src/extensions/inflight.js";
import { REVOCATION_FIXTURE, startRevocationReplicas } from "../helpers/revocation-replicas.js";

/**
 * Plan task 1.5c: withdrawing a revoked registration aborts only its own in-flight work. On a
 * sibling that dropped the fan-out hint (only the grant epoch reaches it), one tool key and one
 * route key are revoked while a call of each, and of an unaffected tool and route, is in flight:
 * the revoked tool call and route request end within 5 s, the unaffected ones keep running and
 * finish normally. Every handler ignores its signal, so only the kernel can end them.
 */
it("aborts only the in-flight calls of the revoked tool and route within 5 s", async () => {
  const r = await startRevocationReplicas({ enforce: true, inflight: true });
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
