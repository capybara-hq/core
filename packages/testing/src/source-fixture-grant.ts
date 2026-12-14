import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { KERNEL_SOURCE_FIXTURE_GRANT, type KernelAppOptions } from "@capybara-hq/kernel";

/** Explicitly grant the complete sensitive key list of one trusted source fixture.
 * Use only in disposable test databases with fixture credentials. Never use real tokens. */
export interface SourceFixtureGrant {
  entry: string;
  plugin: string;
  version: string;
  expectedKeys: readonly string[];
}

export async function sourceFixtureOptions(
  pin: SourceFixtureGrant | undefined,
  extensions: readonly string[],
): Promise<KernelAppOptions> {
  if (!pin) return {};
  if (!isAbsolute(pin.entry) || !extensions.includes(pin.entry))
    throw new Error("Expected a declared source fixture entry");
  const entryUrl = pathToFileURL(pin.entry).href;
  const { default: fixture } = await import(entryUrl);
  if (
    fixture.name !== pin.plugin ||
    fixture.version !== pin.version ||
    typeof fixture.setup !== "function"
  )
    throw new Error("Source fixture does not match its pin");
  return {
    [KERNEL_SOURCE_FIXTURE_GRANT]: Object.freeze({
      plugin: pin.plugin,
      version: pin.version,
      entryUrl,
      setup: fixture.setup,
      expectedKeys: Object.freeze([...pin.expectedKeys]),
    }),
  };
}
