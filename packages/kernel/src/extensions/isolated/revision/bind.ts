import type { KernelExtensionContext } from "../../../ctx/create-ctx.js";
import type { ChildCallback } from "../child-protocol.js";
import type { IsolatedExtensionQuota, IsolatedLanes, ServingRole } from "../lanes.js";
import type { IsolationObserver } from "../metrics.js";
import {
  bindBus,
  bindHttpRoute,
  bindObserveHook,
  bindPolicyHook,
  bindQueue,
  bindServiceEvent,
  bindSetupCheck,
  bindTool,
  bindUiCallback,
} from "./bind-core.js";
import {
  bindChannel,
  bindContext,
  bindConversationTarget,
  bindCounter,
  bindTriggerSource,
} from "./bind-messaging.js";
import {
  bindConnector,
  bindDirectory,
  bindFilePreview,
  bindIdentitySource,
  bindObjectStore,
  bindPushProvider,
  bindWebFetch,
  bindWebSearch,
} from "./bind-providers.js";
import { bindDeviceProvider } from "./device.js";
import { createRevisionSender } from "./dispatch.js";
import type { Authorize, BindDeps, Effective } from "./types.js";

export async function bindCallback(
  ctx: KernelExtensionContext,
  lanes: IsolatedLanes,
  descriptor: ChildCallback,
  effective: Effective,
  authorize: Authorize,
  roles: readonly ServingRole[],
  quota: IsolatedExtensionQuota,
  observer: IsolationObserver | undefined,
  deps: BindDeps,
): Promise<void> {
  const send = createRevisionSender(
    ctx,
    lanes,
    descriptor,
    effective,
    authorize,
    roles,
    quota,
    observer,
    deps,
  );
  switch (descriptor.kind) {
    case "device-provider":
      bindDeviceProvider(ctx, descriptor, send, authorize, roles, quota, deps);
      break;
    case "http.route":
      bindHttpRoute(ctx, descriptor, send, deps);
      break;
    case "tool":
      bindTool(ctx, descriptor, send);
      break;
    case "ui.view":
    case "ui.action":
    case "ui.query":
      bindUiCallback(ctx, descriptor, send);
      break;
    case "setup.check":
      bindSetupCheck(ctx, descriptor, send, deps);
      break;
    case "service.event":
      bindServiceEvent(ctx, descriptor, send, deps);
      break;
    case "queue":
      bindQueue(ctx, descriptor, send);
      break;
    case "bus":
      await bindBus(ctx, descriptor, send);
      break;
    case "hook.policy":
      bindPolicyHook(ctx, descriptor, send, deps);
      break;
    case "hook.observe":
      bindObserveHook(ctx, descriptor, send);
      break;
    case "trigger-source":
      bindTriggerSource(ctx, descriptor, send, deps);
      break;
    case "context":
      bindContext(ctx, descriptor, send);
      break;
    case "counter":
      bindCounter(ctx, descriptor, send, deps);
      break;
    case "channel":
      bindChannel(ctx, descriptor, send, observer, deps);
      break;
    case "directory":
      bindDirectory(ctx, descriptor, send, deps);
      break;
    case "web-search":
      bindWebSearch(ctx, descriptor, send, deps);
      break;
    case "conversation-target":
      bindConversationTarget(ctx, descriptor, send, deps.manifest.name);
      break;
    case "web-fetch":
      bindWebFetch(ctx, descriptor, send, deps);
      break;
    case "file-preview":
      bindFilePreview(ctx, descriptor, send);
      break;
    case "identity-source":
      bindIdentitySource(ctx, descriptor, send, deps);
      break;
    case "connector":
      bindConnector(ctx, descriptor, send, deps);
      break;
    case "object-store":
      bindObjectStore(ctx, descriptor, send, observer, deps);
      break;
    case "push-provider":
      bindPushProvider(ctx, descriptor, send, deps);
      break;
  }
}
