import { Module } from "@nestjs/common";
import { InvalidationHints } from "./invalidation-hints.js";

/**
 * Account invalidation hints (account invalidation stream spec §4): {@link InvalidationHints}, which
 * writers call after their commit. It needs only the global kernel bus and logger, so any module
 * may import it, whatever role runs it (api requests, worker jobs, the gateway). The topic builders
 * are plain functions in `hints.ts`. The streams that deliver hints are `MeStreamModule`'s.
 */
@Module({
  providers: [InvalidationHints],
  exports: [InvalidationHints],
})
export class InvalidationHintsModule {}
