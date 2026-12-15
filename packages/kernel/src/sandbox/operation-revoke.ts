import {
  type DeviceProvider,
  SANDBOX_TAG_RE,
  type SandboxHandle,
  SandboxOperationOutcomeUnknownError,
} from "@capybara-hq/plugin-sdk";
import { parseOpResult } from "@capybara-hq/plugin-sdk/device-protocol";

export const OPERATION_REVOKE = "sandbox-operation-revoke";

/**
 * One tag per cancellation keeps retries independent, even with the smallest relay frame.
 * Only the server-selected tag may be acknowledged. Never trust a returned tag as a key.
 */
export async function killTag(
  provider: Pick<DeviceProvider, "kill">,
  handle: SandboxHandle,
  tag: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (!SANDBOX_TAG_RE.test(tag)) throw new Error("Malformed stored command tag");
  return verifiedTag(tag, await provider.kill(handle, { tags: [tag] }, signal));
}

export function verifiedTag(tag: string, reply: unknown): boolean {
  const { killed, stopped } = parseOpResult("kill", reply);
  if (
    killed.length > 1 ||
    killed.some((value) => value !== tag) ||
    stopped.length !== 1 ||
    stopped[0] !== tag
  ) {
    throw new SandboxOperationOutcomeUnknownError(
      "The device did not confirm the exact command stop",
    );
  }
  return killed.length === 1;
}
