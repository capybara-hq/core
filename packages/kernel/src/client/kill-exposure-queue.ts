import { Module } from "@nestjs/common";
import { QueueModule } from "../infra/queue/queue.module.js";

/** Older relays leave the report in the outbox because they do not register this queue. */
export const CLIENT_KILL_EXPOSURE_QUEUE = "cap-client-kill-exposure";
export const CLIENT_KILL_EXPOSURE_JOB = "client-kill-exposure-v1";
export const CLIENT_KILL_NOTIFICATION_JOB = "client-kill-notify-v1";

const queue = QueueModule.registerQueue(CLIENT_KILL_EXPOSURE_QUEUE);

@Module({ imports: [queue], exports: [queue] })
export class ClientKillExposureQueueModule {}
