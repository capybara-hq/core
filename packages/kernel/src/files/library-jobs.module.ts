import { Module } from "@nestjs/common";
import { StorageModule } from "../storage/storage.module.js";
import { FileLibraryHashJob } from "./hash-job.js";
import { LibraryFilesModule } from "./library.module.js";

/** Hashing of migrated blobs ({@link FileLibraryHashJob}), provided to the worker. */
@Module({
  imports: [StorageModule, LibraryFilesModule],
  providers: [FileLibraryHashJob],
  exports: [FileLibraryHashJob],
})
export class FileLibraryJobsModule {}
