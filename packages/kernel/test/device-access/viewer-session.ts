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
) {
  const { sessionId } = await app.get<SessionService>(SessionService).create(scope.accountId, {});
  const origin = { ...scope, extension: "fake-device-access", contribution: "viewer" };
  const pair = await issueViewerBinding(
    redis,
    app.get(KEYRING),
    origin,
    sessionId,
    Math.floor(Date.now() / 1000) + 300,
  );
  return {
    ...pair,
    sessionId,
    run<T>(work: () => Promise<T>) {
      const caller = {};
      bindViewerCaller(caller, { ...origin, binding: pair.binding });
      return withViewerCaller(caller, work);
    },
  };
}
