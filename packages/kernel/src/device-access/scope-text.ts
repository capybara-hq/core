/**
 * A host service call's scope that is not one the kernel issued: the same text in process
 * (`host-services.ts`) and in an isolated child (`extensions/isolated/codecs/device-access.ts`).
 * A leaf module, so the backend does not depend on the isolation codec.
 */
export const HOST_SCOPE_TEXT =
  "A host service call takes { call, deviceId } with the tool call the kernel passed to the running tool handler, or { person, deviceId } with the person handle the kernel passed to the running page action or query; neither is valid after its handler settles.";

export const STOP_UNCONFIRMED_TEXT =
  "The previous start has no confirmed stop. Reinstall is blocked. If permitted, create a new device in Settings. Chats stay on the original device. Until the old service is confirmed stopped, avoid the same local directory to prevent simultaneous edits.";
