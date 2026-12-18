// Phase 5.1e PR 3a (#1519): the production ListingHost, reading everything a LoopbackListing
// checks from the revision's own kernel support (backend lookup, live scope, the permission lease)
// and the PG change history. Spec: docs/superpowers/specs/2026-12-19-isolated-device-access-routes-design.md.
import type { LoopbackListingSupport } from "../../ctx/create-ctx.js";
import type {
  ListingActual,
  ListingExpectation,
  ListingHistory,
  ListingHost,
  ListingLive,
} from "./loopback-listing.js";

/**
 * A host for one listing of `service`. The lookup compares the expected key inside the backend
 * and reads the rows in the same transaction; `readRows` returns those rows for the lookup that
 * matched, once, and refuses without one (reads of a listing never overlap).
 */
export function createListingHost(
  support: LoopbackListingSupport,
  service: string,
  now: () => number = Date.now,
): ListingHost {
  const rows = new WeakMap<ListingExpectation, unknown>();
  // the bound device's provider and its loaded `plugin@version`, from the first history read (at
  // bind): a provider unloaded or reloaded on this replica since then is no longer current
  let bound: { provider: string; loaded: string } | undefined;
  let unbound = false;
  return {
    now,
    current: () => {
      if (unbound || bound === undefined || !support.active()) return false;
      return support.loadedProvider(bound.provider) === bound.loaded;
    },
    async live(binding): Promise<ListingLive> {
      const [scope, permissions] = await Promise.all([
        support.live({ orgId: binding.orgId, conversationId: binding.conversationId }),
        support.permissions(),
      ]);
      return {
        // a superseded or disposing revision is no longer the live one
        revision: support.active() ? support.revision : undefined,
        services: support.services,
        // the support exists only for a revision that declares loopback ports
        loopbackDeclared: true,
        permissions,
        conversation: scope.conversation,
        root: scope.root,
        unattended: scope.unattended,
      };
    },
    async history(expected): Promise<ListingHistory> {
      const { provider, ...read } = await support.history(expected);
      if (bound === undefined && !unbound) {
        const loaded = support.loadedProvider(provider);
        if (loaded === undefined) unbound = true;
        else bound = { provider, loaded };
      }
      // a device moved to another provider also advances the binding digest
      if (bound !== undefined && bound.provider !== provider) unbound = true;
      return read;
    },
    async resolveKey(expected, signal): Promise<ListingActual> {
      rows.delete(expected);
      signal.throwIfAborted();
      const { key, unattended, views } = await support.lookup(expected, service);
      signal.throwIfAborted();
      rows.set(expected, views);
      return { key, unattended };
    },
    async readRows(key, signal): Promise<unknown> {
      const views = rows.get(key);
      rows.delete(key);
      signal.throwIfAborted();
      if (views === undefined) throw new Error("No matched lookup to read");
      return views;
    },
  };
}
