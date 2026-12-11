import { Module } from "@nestjs/common";
import { ClientModule } from "../client/client.module.js";
import { ConversationsModule } from "../conversations/conversations.module.js";
import { ExtensionsModule } from "../extensions/extensions.module.js";
import { FilesModule } from "../files/files.module.js";
import { EmbedTicketsModule } from "./embed-tickets.js";
import { OrgUiStreams, UiStreamMembership } from "./ui-stream.js";
import { UiViews } from "./views.js";

/**
 * Extension UI on the kernel side: the views and actions (`ctx.ui`), the embed tokens
 * ({@link EmbedTicketsModule}, re-exported; the extension host verifies them with the same
 * provider) and the org UI refresh stream.
 */
@Module({
  // ClientModule: the browser kill switch's build check of the kernel bridge (plan task 1.5b)
  imports: [ExtensionsModule, ConversationsModule, FilesModule, EmbedTicketsModule, ClientModule],
  providers: [UiViews, UiStreamMembership, OrgUiStreams],
  exports: [UiViews, OrgUiStreams, EmbedTicketsModule],
})
export class UiModule {}
