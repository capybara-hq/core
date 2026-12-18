import type { DeviceAccessScope } from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import { SessionService } from "../../src/identity/sessions.js";
import { KEYRING } from "../../src/infra/tokens.js";
import {
  bindViewerCaller,
  issueViewerBinding,
  withViewerCaller,
} from "../../src/ui/viewer-binding.js";

export async function viewerSession(
  app: { get<T>(key: unknown): T },
  redis: Redis,
  scope: DeviceAccessScope,
  exp = Math.floor(Date.now() / 1000) + 300,
  extension = "fake-device-access",
) {
  const { sessionId } = await app.get<SessionService>(SessionService).create(scope.accountId, {});
  const origin = { ...scope, extension, contribution: "viewer" };
  const pair = await issueViewerBinding(redis, app.get(KEYRING), origin, sessionId, exp);
  return {
    ...pair,
    sessionId,
    /** Runs `work` as the handler of a route request by this viewer (`deadline`: a unary one). */
    run<T>(work: () => Promise<T>, opts: { deadline?: number; signal?: AbortSignal } = {}) {
      const caller = {};
      bindViewerCaller(caller, { ...origin, binding: pair.binding });
      return withViewerCaller(caller, work, opts);
    },
  };
}
