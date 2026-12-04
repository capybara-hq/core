import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { KernelEvents } from "../infra/events/kernel-events.js";
import { orgCapsTopic } from "./hints.js";
import { InvalidationHints } from "./invalidation-hints.js";

/**
 * Bridges the in-process `catalog.org-intent-changed` event (emitted after the commit of a catalog
 * write) to the account invalidation stream (spec §4 "Org intent"): an event naming an org
 * publishes `capabilities` on that org's caps topic. A deployment-wide event (no org) publishes
 * nothing here: its orgs are the plugin effect pairs the writer owed, and each pair's job
 * publishes for its org when it settles (`PluginScopeSync`), so no writer reads every org.
 */
@Injectable()
export class OrgIntentHintsBridge implements OnModuleInit, OnModuleDestroy {
  private off: (() => void) | undefined;

  constructor(
    @Inject(KernelEvents) private readonly events: Pick<KernelEvents, "on">,
    @Inject(InvalidationHints) private readonly hints: Pick<InvalidationHints, "publish">,
  ) {}

  onModuleInit(): void {
    this.off = this.events.on("catalog.org-intent-changed", async ({ orgId }) => {
      // already after the commit (the emitter's afterCommit)
      if (typeof orgId === "string") {
        await this.hints.publish([orgCapsTopic(orgId)], { kind: "capabilities" });
      }
    });
  }

  onModuleDestroy(): void {
    this.off?.();
  }
}
