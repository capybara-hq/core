import { expect, it } from "vitest";
import {
  REVOCATION_FIXTURE,
  REVOCATION_PROVIDED,
  startRevocationReplicas,
} from "../helpers/revocation-replicas.js";

/**
 * A sibling that cannot read its revision grant (plan task 1.5a, "Failed revalidation closes the
 * affected authority"): the loaded revision stays loaded and nothing is withdrawn, but none of
 * its registrations is dispatched until a read succeeds again: a tool call is refused, a policy
 * hook denies, a route answers 503, a provider call is refused, and a capability is refused as
 * unconfirmed.
 */
it("closes the registrations of a sibling whose grant read fails, and reopens them after", async () => {
  const r = await startRevocationReplicas({ inflight: true, provider: true });
  try {
    const { sibling, siblingCtx } = r;
    const leases = (
      sibling as unknown as {
        revisionLeases: {
          options: { read: (sha256s: readonly string[]) => Promise<unknown> };
          fence: (plugin?: string) => Promise<void>;
        };
      }
    ).revisionLeases;
    const echo = () => {
      const handler = r.siblingTools.handler({
        kind: "plugin",
        plugin: REVOCATION_FIXTURE,
        name: "echo",
      });
      if (handler === undefined) throw new Error("The sibling serves echo");
      return handler({}, { signal: new AbortController().signal } as never);
    };
    // the provider as the kernel calls it (its provided implementation on the sibling)
    const provider = () => {
      const impl = sibling
        .current(REVOCATION_FIXTURE)
        ?.provided.get(REVOCATION_PROVIDED as never) as
        | { search: (q: string) => Promise<unknown>; extra: { ping: () => Promise<string> } }
        | undefined;
      if (!impl) throw new Error("The sibling provides the extension point");
      return impl;
    };
    const search = () => provider().search("q");
    // a nested member of the provider (as a device provider's dialIn)
    const ping = () => provider().extra.ping();
    const route = async () =>
      (await fetch(`${r.siblingUrl}/plugins/${REVOCATION_FIXTURE}/stream-kept`)).status;
    // serving before: the tool answers, the policy hook allows
    await expect(echo()).resolves.toMatchObject({ content: [{ text: "echo" }] });
    expect(await r.policyOnSibling()).toEqual({ allowed: true });
    await expect(search()).resolves.toEqual({ results: [] });
    await expect(ping()).resolves.toBe("pong");

    // the sibling's grant reads fail from now on; a fence revalidates (as a hint or an epoch
    // change would)
    const read = leases.options.read;
    leases.options.read = async () => {
      throw new Error("the grant read failed");
    };
    await leases.fence(REVOCATION_FIXTURE);

    await expect(echo()).rejects.toMatchObject({
      name: "ExtensionPermissionError",
      message: expect.stringMatching(/cannot be confirmed right now/),
    });
    expect(await r.policyOnSibling()).toMatchObject({ allowed: false, plugin: REVOCATION_FIXTURE });
    expect(await route()).toBe(503);
    await expect(search()).rejects.toMatchObject({
      name: "ExtensionPermissionError",
      message: expect.stringMatching(/cannot be confirmed right now/),
    });
    await expect(ping()).rejects.toMatchObject({ name: "ExtensionPermissionError" });
    await expect(siblingCtx.kv.get("k")).rejects.toMatchObject({
      message: expect.stringMatching(/cannot be confirmed right now/),
    });
    // nothing was withdrawn: the revision stays loaded with its registrations
    expect(r.echoOnSibling()).toBe(true);
    expect(sibling.current(REVOCATION_FIXTURE)).toBeDefined();

    // a successful read reopens every registration
    leases.options.read = read;
    await leases.fence(REVOCATION_FIXTURE);
    await expect(echo()).resolves.toMatchObject({ content: [{ text: "echo" }] });
    expect(await r.policyOnSibling()).toEqual({ allowed: true });
    await expect(search()).resolves.toEqual({ results: [] });
    await expect(ping()).resolves.toBe("pong");
  } finally {
    await r.close();
  }
});
