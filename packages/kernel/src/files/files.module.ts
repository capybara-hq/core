import { Module } from "@nestjs/common";
import { ConversationsModule } from "../conversations/conversations.module.js";
import { ExtensionsModule } from "../extensions/extensions.module.js";
import { PlatformCapabilityPolicyModule } from "../extensions/platform-capability-policy.js";
import { SkillsModule } from "../skills/skills.module.js";
import { StorageModule } from "../storage/storage.module.js";
import { LibraryReadModule } from "./library-read.module.js";
import { PreviewerRegistry } from "./previewers.js";

/**
 * File previewers (`file-preview@1`): which previewers take a file (a conversation file, a share's
 * snapshot, a skill file, a library file), the org's order, rendering.
 */
@Module({
  imports: [
    ExtensionsModule,
    ConversationsModule,
    LibraryReadModule,
    SkillsModule,
    StorageModule,
    PlatformCapabilityPolicyModule,
  ],
  providers: [PreviewerRegistry],
  exports: [PreviewerRegistry],
})
export class FilesModule {}
