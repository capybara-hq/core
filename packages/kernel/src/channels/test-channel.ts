import { createHash, randomBytes } from "node:crypto";
import type { Channel, ExtensionManifest } from "@capybara-hq/plugin-sdk";
import { KernelConfigSchema } from "../config/schema.js";
import { createExtensionNet } from "../ctx/net.js";
import { channelFixtureFor } from "../extensions/isolation-test-seam.js";
import type { KernelFixtureTrust } from "../lifecycle/tokens.js";
import { bindChannelConfig, brokeredChannel } from "./broker.js";

/** Standalone channel tests use the real broker and network checks. Only a pinned
 * source fixture admits a loopback server, as in a kernel started by the harness. */
export function testBrokeredChannel(
  provider: Channel,
  manifest: ExtensionManifest,
  deployment: unknown,
  trust: KernelFixtureTrust,
  entry: string,
): Channel {
  const fixture = channelFixtureFor(trust, manifest, entry);
  const controller = new AbortController();
  const config = KernelConfigSchema.parse({
    db: { url: "postgres://localhost/test" },
    redis: { url: "redis://localhost" },
    masterKey: randomBytes(32).toString("base64"),
    net: { allowInsecureLoopback: !!fixture },
  });
  const net = createExtensionNet({
    plugin: manifest.name,
    config: { get: () => config },
    allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
    signal: controller.signal,
    privateEndpointDeclared: () => false,
    privateEndpointGranted: () => ({ allowed: false, reason: "ungranted" }),
    log: { warn() {} },
  });
  const channel = brokeredChannel(provider, {
    fixture,
    net,
    network: manifest.permissions?.network ?? [],
    declarations: manifest.permissions?.channelCredentials ?? [],
    deployment: () => deployment,
    org: () => "test",
    grant: async () => controller.signal,
    version: (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex"),
  });
  function bound<T extends { config: unknown; connectionId?: string }>(args: T) {
    const config = { ...(args.config as object) };
    bindChannelConfig(config, args.connectionId ?? "test");
    return { ...args, config };
  }
  const { sendFile, webhook } = channel;
  return {
    ...channel,
    connect: (args) => channel.connect(bound(args)),
    send: (args) => channel.send(bound(args)),
    update: (args) => channel.update(bound(args)),
    ...(sendFile && { sendFile: (args) => sendFile(bound(args)) }),
    ...(webhook && { webhook: { handle: (args) => webhook.handle(bound(args)) } }),
  };
}
