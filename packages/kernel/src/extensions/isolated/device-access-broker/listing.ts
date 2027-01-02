import { randomUUID } from "node:crypto";
import type { KernelExtensionContext } from "../../../ctx/create-ctx.js";
import { linkSignals } from "../../../linked-signal.js";
import type { DeviceAccessReply } from "../codecs/device-access.js";
import type { Invocation } from "../lanes.js";
import { createListingHost } from "../listing-host.js";
import {
  LISTING_CALL_FIELDS,
  type ListingCall,
  type ListingFacts,
  type ListingOutcome,
  type ListingSource,
  LoopbackListing,
} from "../loopback-listing.js";
import { answer, refuse, remainingMs } from "./common.js";

/**
 * Per invocation: its one loopback listing (5.1e PR 3a), bound to the first service it reads. The
 * map is keyed by the host's own invocation object, so no other invocation or lane can reach it;
 * its id stands for both the invocation and the lane in the listing's facts.
 */
const listings = new WeakMap<
  Invocation,
  { listing: LoopbackListing; facts: ListingFacts; reference: Promise<string> }
>();

/** How one invocation's listing binds: the host's own source object and the facts it verified. */
export interface ListingBinding {
  entry: "tool" | "http-unary";
  origin: object;
  orgId: string;
  accountId: string;
  conversationId: string;
  /** The root the source names (a tool call's own); a route's comes from the host's live read. */
  root?: string;
  /** The embed facts of a unary route source. */
  embed?: Pick<ListingFacts, "contribution" | "viewerRole" | "viewerExpiresAt">;
  source: (rootConversationId: string) => ListingSource;
}

/**
 * One `loopbackPorts` read through the invocation's LoopbackListing, bound on the first read to
 * the host's source, the owner's conversation, its root and the root's bound device (read by the
 * host; the listing rechecks it). A refused bind stays cached: the invocation fails closed.
 */
export async function readListing(
  ctx: KernelExtensionContext,
  scope: Invocation,
  signal: AbortSignal,
  service: string,
  binding: ListingBinding,
): Promise<DeviceAccessReply> {
  const support = ctx.loopbackListing;
  if (!support || (scope.role !== "api" && scope.role !== "worker")) return refuse();
  // the listing is sealed when the invocation ends: without both hooks that would hold only
  // through garbage collection, so the listing is not bound at all (#2271 F4)
  const { cleanup, signal: parent } = scope;
  if (cleanup === undefined || parent === undefined) return refuse();
  const role = scope.role;
  return answer(
    scope,
    signal,
    async () => {
      let entry = listings.get(scope);
      if (entry === undefined) {
        const live = await support.live({
          orgId: binding.orgId,
          conversationId: binding.conversationId,
        });
        const deviceId = live.root?.deviceId;
        const root = binding.root ?? live.conversation?.rootConversationId;
        if (typeof deviceId !== "string" || typeof root !== "string") return refuse();
        entry = listings.get(scope);
        if (entry === undefined) {
          const id = randomUUID();
          const facts: ListingFacts = {
            entry: binding.entry,
            origin: binding.origin,
            invocation: id,
            lane: id,
            role,
            mode: "org",
            extension: support.extension,
            revision: support.revision,
            orgId: binding.orgId,
            accountId: binding.accountId,
            ownerAccountId: binding.accountId,
            conversationId: binding.conversationId,
            rootConversationId: root,
            deviceId,
            service,
            action: "loopbackPorts",
            deadline: Date.now() + remainingMs(scope),
            ...binding.embed,
          };
          const listing = new LoopbackListing(createListingHost(support, service), facts, parent);
          cleanup.add(() => {
            listing.seal();
            return undefined;
          });
          const reference = listing.bind(binding.source(root));
          reference.catch(() => {});
          entry = { listing, facts, reference };
          listings.set(scope, entry);
        }
      }
      const { listing, facts } = entry;
      const reference = await entry.reference;
      const callFacts = Object.fromEntries(
        LISTING_CALL_FIELDS.map((field) => [field, facts[field]]),
      ) as unknown as ListingCall;
      let outcome: ListingOutcome | undefined;
      // the call's signal and its deadline, released when the read settles
      const linked = linkSignals([signal]);
      linked.deadline(remainingMs(scope));
      try {
        await listing.read(
          { method: "loopbackPorts", reference, service },
          callFacts,
          linked.signal,
          (published) => {
            outcome = published;
          },
        );
      } finally {
        linked.dispose();
      }
      if (outcome === undefined) return refuse();
      if (!outcome.ok) throw outcome.error;
      return outcome.views;
    },
    undefined,
    ctx.log,
  );
}
