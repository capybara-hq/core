import { Module } from "@nestjs/common";
import { InvalidationHints } from "./invalidation-hints.js";
import { OrgIntentHintsBridge } from "./org-intent-bridge.js";

/**
 * Account invalidation hints (account invalidation stream spec §4): {@link InvalidationHints}, which
 * writers call after their commit. It needs only the global kernel bus and logger, so any module
 * may import it, whatever role runs it (api requests, worker jobs, the gateway). The topic builders
 * are plain functions in `hints.ts`. The streams that deliver hints are `MeStreamModule`'s.
 * {@link OrgIntentHintsBridge} turns the in-process `catalog.org-intent-changed` event into an
 * org's `capabilities` hint.
 */
@Module({
  providers: [InvalidationHints, OrgIntentHintsBridge],
  exports: [InvalidationHints],
})
export class InvalidationHintsModule {}
