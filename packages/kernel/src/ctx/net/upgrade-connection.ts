import type { ExtensionWebSocketOptions } from "@capybara-hq/plugin-sdk";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import {
  recordUpgradeClosed,
  recordUpgradeOpened,
  type UpgradeCloseReason,
  type UpgradeKind,
} from "../../infra/metrics/kernel-metrics.js";
import type { PrivateEndpointMatch } from "../../net/private-endpoints.js";
import { NetDeniedError, normalizeHost } from "../../net/public-address.js";
import type { ConnectionPolicy, KernelClose } from "../../net/upgrade.js";
import { UPGRADE_LIMIT_DEFAULTS, type UpgradeLimitsConfig } from "../../net/upgrade-limits.js";
import type { ExtensionNetRuntime, KernelExtensionNet, OpenUpgrade } from "./types.js";

/** Handshake headers the kernel owns. */
const KERNEL_HANDSHAKE_HEADERS = new Set([
  "host",
  "connection",
  "upgrade",
  "content-length",
  "transfer-encoding",
  "te",
  "trailer",
  "keep-alive",
]);

/** At most this many redirects of an upgrade handshake are followed. */
export const UPGRADE_MAX_REDIRECTS = 3;

/** A `ctx.net` whose upgraded connections are refused (a context without the network service). */
export function unavailableUpgrades(
  error: () => Error,
): Pick<KernelExtensionNet, "websocket" | "upgrade"> {
  return {
    async websocket() {
      throw error();
    },
    async upgrade() {
      throw error();
    },
  };
}

/** Validates extension-supplied handshake headers: the kernel owns the framing ones. */
export function handshakeHeaders(
  init: RequestInit["headers"] | undefined,
  websocket: boolean,
): Headers {
  const headers = new Headers(init);
  for (const name of headers.keys()) {
    if (KERNEL_HANDSHAKE_HEADERS.has(name) || (websocket && name.startsWith("sec-websocket-"))) {
      throw new TypeError(`The handshake header ${name} is set by the kernel`);
    }
  }
  return headers;
}

/** The `net.upgrades` in force (the defaults for a config built without them, e.g. tests). */
export function upgradeConfig(config: Pick<KernelConfigService, "get">): UpgradeLimitsConfig {
  const configured = (config.get().net as { upgrades?: Partial<UpgradeLimitsConfig> }).upgrades;
  return { ...UPGRADE_LIMIT_DEFAULTS, ...configured };
}

export function normalizeProtocols(protocols: ExtensionWebSocketOptions["protocols"]): string[] {
  if (protocols === undefined) return [];
  if (typeof protocols === "string") return [protocols];
  return [...protocols];
}

/** The URL of an upgrade as given, with its scheme checked for the operation. */
export function upgradeUrl(
  runtime: ExtensionNetRuntime,
  raw: string,
  kind: UpgradeKind,
  orgId: string | undefined,
): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw runtime.refusal(
      new NetDeniedError("net.insecure_url", "", "The URL is not valid."),
      orgId,
      undefined,
      kind,
    );
  }
  const allowed = kind === "websocket" ? ["wss:", "ws:", "https:", "http:"] : ["https:", "http:"];
  if (!allowed.includes(url.protocol) || url.hash !== "") {
    const host = normalizeHost(url.hostname);
    throw runtime.refusal(
      new NetDeniedError(
        "net.insecure_url",
        host,
        `The URL must use ${kind === "websocket" ? "wss" : "https"} and carry no fragment (${host}).`,
      ),
      orgId,
      undefined,
      kind,
    );
  }
  return url;
}

export function reserveInstance(
  runtime: ExtensionNetRuntime,
  owner: string | undefined,
  cfg: UpgradeLimitsConfig,
  firstHost: string,
  orgId: string | undefined,
  kind: UpgradeKind,
): () => void {
  const { perOrg } = runtime;
  const orgKey = owner ?? "";
  if ((perOrg.get(orgKey) ?? 0) >= cfg.perInstancePerOrg) {
    throw runtime.refusal(
      new NetDeniedError(
        "egress.upgrade_limit",
        firstHost,
        `Too many upgraded connections: this extension instance holds ${cfg.perInstancePerOrg} for ${owner === undefined ? "the deployment" : "this organization"} (net.upgrades.perInstancePerOrg). Close an open connection and retry, or ask a super admin to raise net.upgrades.`,
      ),
      orgId,
      undefined,
      kind,
    );
  }
  perOrg.set(orgKey, (perOrg.get(orgKey) ?? 0) + 1);

  let released = false;
  return () => {
    if (released) return;
    released = true;

    const left = (perOrg.get(orgKey) ?? 1) - 1;
    if (left <= 0) perOrg.delete(orgKey);
    else perOrg.set(orgKey, left);
  };
}

export function trackUpgradedConnection(
  runtime: ExtensionNetRuntime,
  params: {
    kind: UpgradeKind;
    cfg: UpgradeLimitsConfig;
    orgs: readonly (string | undefined)[];
    owner: string | undefined;
    signal: AbortSignal | undefined;
    release: () => void;
    match?: PrivateEndpointMatch | undefined;
    grants: AbortSignal[];
  },
) {
  const { kind, cfg, orgs, owner, signal: callerSignal, release, match, grants } = params;
  const { deps, limiter, open, meter } = runtime;
  const limits = match?.limits;
  const policy: ConnectionPolicy = {
    plugin: deps.plugin,
    kind,
    maxMessageBytes: cfg.maxMessageBytes,
    maxBytesIn: limits?.maxBytesIn,
    maxBytesOut: limits?.maxBytesOut,
    idleMs: Math.min(cfg.idleSeconds, limits?.idleSeconds ?? Number.POSITIVE_INFINITY) * 1000,
    ...(kind === "websocket" && { pingMs: cfg.pingSeconds * 1000 }),
    ...(limits?.maxDurationSeconds !== undefined && {
      maxDurationMs: limits.maxDurationSeconds * 1000,
    }),
    bucket: limiter.bucket(deps.plugin, cfg),
    meter: (direction, bytes) => meter(owner, direction, bytes),
  };
  let detach = () => {};
  let entry: OpenUpgrade | undefined;
  let ended = false;
  return {
    policy,
    release,
    closed(why: UpgradeCloseReason) {
      if (ended) return;
      ended = true;
      detach();
      if (entry) open.delete(entry);
      release();
      recordUpgradeClosed(deps.plugin, kind, why);
    },
    track(close: (close: KernelClose) => void) {
      entry = { orgs, close };
      open.add(entry);
      recordUpgradeOpened(deps.plugin, kind);
      const listeners: [AbortSignal, () => void][] = [
        [deps.signal, () => close({ code: 1001, reason: "going away", why: "retired" })],
        ...grants.map(
          (signal) =>
            [signal, () => close({ code: 1008, reason: "permission revoked", why: "revoked" })] as [
              AbortSignal,
              () => void,
            ],
        ),
      ];
      if (callerSignal !== undefined) {
        listeners.push([callerSignal, () => close({ code: 1000, reason: "", why: "caller" })]);
      }
      for (const [signal, listener] of listeners) {
        signal.addEventListener("abort", listener, { once: true });
      }
      detach = () => {
        for (const [signal, listener] of listeners) {
          signal.removeEventListener("abort", listener);
        }
      };
      // a source that ended while the handshake completed
      for (const [signal, listener] of listeners) {
        if (signal.aborted) {
          listener();
          break;
        }
      }
    },
  };
}
