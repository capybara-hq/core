import { Module } from "@nestjs/common";
import { MeStreamAccess, MeStreams } from "./me-stream.js";

/**
 * This replica's account invalidation streams ({@link MeStreams}, served by `MeStreamController`,
 * listed in `ApiModule`'s controllers). Imported only by `ApiModule`, so a process without the api
 * role holds no stream machinery.
 */
@Module({
  providers: [MeStreamAccess, MeStreams],
  exports: [MeStreams],
})
export class MeStreamModule {}
