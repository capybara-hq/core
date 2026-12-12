import type { ExtensionContext } from "@capybara-hq/plugin-sdk";

/** The namespaced capabilities the fixture calls without declaring them. */
export type Capability = "kv" | "lock" | "bus" | "queue";

/** One call of each capability, through the capability's own API object. */
type Api = Record<string, (...args: unknown[]) => Promise<unknown>>;
const CALLS: Readonly<Record<Capability, (api: Api) => Promise<unknown> | undefined>> =
  Object.freeze({
    kv: (api) => api.set?.("probe", "1", { ttlSeconds: 60 }),
    lock: (api) => api.acquire?.("probe", { ttlMs: 1_000 }),
    bus: (api) => api.publish?.("probe", { at: "probe" }),
    queue: (api) => api.add?.("probe", { at: "probe" }),
  });

/**
 * Calls one namespaced capability the manifest does not declare and answers what happened: the
 * error's name and message when the kernel refused it, `ok` when it did not.
 *
 * The capability is reached by a computed member on purpose: `check:extension-permissions` cannot
 * name it statically, so this undeclared use reaches the kernel's runtime check, the backstop the
 * fixture exists to prove.
 */
export async function probe(
  ctx: ExtensionContext,
  capability: Capability,
): Promise<{ ok: true } | { ok: false; name: string; message: string }> {
  try {
    await CALLS[capability](ctx[capability] as unknown as Api);
    return { ok: true };
  } catch (error) {
    const { name, message } = error as Error;
    return { ok: false, name, message };
  }
}
