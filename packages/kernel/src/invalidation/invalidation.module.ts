import { Module } from "@nestjs/common";
import { InvalidationHints } from "./invalidation-hints.js";
import { MeStreamAccess, MeStreams } from "./me-stream.js";

/**
 * Account invalidation hints (account invalidation stream spec): {@link InvalidationHints}, which
 * writers call after their commit, and this replica's account streams ({@link MeStreams}, served
 * by `MeStreamController` under the api role).
 */
@Module({
  providers: [InvalidationHints, MeStreamAccess, MeStreams],
  exports: [InvalidationHints, MeStreams],
})
export class InvalidationModule {}
