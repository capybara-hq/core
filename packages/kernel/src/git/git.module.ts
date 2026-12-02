import { Module } from "@nestjs/common";
import { PermissionCeilingWritesModule } from "../sandbox/permission-authority.module.js";
import { CredentialsModule } from "../tools/credentials.module.js";
import { GitGateway } from "./gateway.js";
import { GitIdentities } from "./identity.js";
import { GitRunEnd } from "./run-end.js";
import { GitSources } from "./sources.js";
import { GitTickets } from "./tickets.js";

/**
 * The git gateway (sandbox git credentials spec §5, §6): run tickets ({@link GitTickets}), whose
 * connector serves a git host for an actor ({@link GitSources}) and the commit identity
 * ({@link GitIdentities}), the gateway's relay ({@link GitGateway}, served by the api role's raw
 * route `/git/v1/*`) and the run-end cleanup ({@link GitRunEnd}). The relay uses connector
 * credentials and the same permission authority lock as org security settings.
 */
@Module({
  imports: [CredentialsModule, PermissionCeilingWritesModule],
  providers: [GitTickets, GitSources, GitIdentities, GitGateway, GitRunEnd],
  exports: [GitTickets, GitSources, GitIdentities, GitGateway, GitRunEnd],
})
export class GitModule {}
