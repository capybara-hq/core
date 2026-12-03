export const EXTENSION_QUEUE_EFFECT_JOB = "extension-queue-effect";
export const EXTENSION_EFFECT_REDRIVE_JOB = "extension-effect-redrive";

export interface ExtensionQueueEffectJob {
  orgId: string;
  plugin: string;
  queue: string;
  jobId: string;
  data: unknown;
}
