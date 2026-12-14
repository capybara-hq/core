import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { KERNEL_CHANNEL_FIXTURE, type KernelAppOptions } from "@capybara-hq/kernel";

/** Pin one source fixture and its fake's exact HTTP origin. Never inferred from kernel config.
 * Use fixture credentials only, never real tokens: loopback HTTP is cleartext. */
export interface ChannelFixture {
  plugin: "slack" | "lark" | "telegram";
  version: string;
  /** The same absolute filename passed in extensions. */
  entry: string;
  origin: string;
}

/** Resolve the actual module in each replica. A path or a name alone cannot opt another fixture in.
 * The test must use fixture credentials only, never real tokens. */
export async function channelFixtureOptions(
  pin: ChannelFixture | undefined,
  extensions: readonly string[],
): Promise<KernelAppOptions> {
  if (!pin) return {};
  if (!isAbsolute(pin.entry) || !extensions.includes(pin.entry))
    throw new Error("Expected an explicit channel fixture entry");
  const entryUrl = pathToFileURL(pin.entry).href;
  const { default: fixture } = await import(entryUrl);
  if (
    fixture.name !== pin.plugin ||
    fixture.version !== pin.version ||
    typeof fixture.setup !== "function"
  )
    throw new Error("Channel fixture does not match its pin");
  return {
    [KERNEL_CHANNEL_FIXTURE]: {
      plugin: pin.plugin,
      point: "channel@1",
      version: pin.version,
      origin: pin.origin,
      entryUrl,
      setup: fixture.setup,
    },
  };
}
