import type { PushMessage, PushProvider, PushResult, PushTarget } from "@capybara-hq/plugin-sdk";

/** Only the delivery job can supply a lazy opener for an authorized registration row. */
export const BROKERED_PUSH_SEND = Symbol("brokered push send");

export type PushRegistrationIdentity = Omit<PushTarget, "token">;

export interface KernelPushProvider extends PushProvider {
  [BROKERED_PUSH_SEND]?(args: {
    registration: PushRegistrationIdentity;
    openToken(): string;
    message: PushMessage;
    signal: AbortSignal;
  }): Promise<PushResult[]>;
}

/** Host-only outcome. A child's RPC error cannot construct it. */
export class PushProxyUnsupportedError extends Error {
  constructor() {
    super("egress.proxy_unsupported");
    this.name = "PushProxyUnsupportedError";
  }
}
