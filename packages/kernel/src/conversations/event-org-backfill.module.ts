import { Module } from "@nestjs/common";
import { EventOrgBackfillJob } from "./event-org-backfill.js";

/** Batched `conversation_events.org_id` backfill ({@link EventOrgBackfillJob}), worker-only. */
@Module({
  providers: [EventOrgBackfillJob],
  exports: [EventOrgBackfillJob],
})
export class EventOrgBackfillModule {}
