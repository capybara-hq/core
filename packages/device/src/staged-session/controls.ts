import type { OperationRules } from "@capybara-hq/plugin-sdk";
import type { DeviceResponse, DeviceSettings } from "@capybara-hq/plugin-sdk/device-protocol";
import type { StagedMachineControl } from "./state.js";

function machineControlErrorKind(
  sdk: typeof import("@capybara-hq/plugin-sdk"),
  error: unknown,
): "fs_gone" | "unsettled" | "denied" | "error" {
  if (sdk.isFileSystemGoneError(error)) return "fs_gone";
  if (sdk.isSandboxWorkUnsettledError(error)) return "unsettled";
  if (sdk.isSandboxScopeDeniedError(error)) return "denied";
  return "error";
}

export async function serveMachineControl(
  machine: StagedMachineControl | undefined,
  req: { id: string; op: string; args: Readonly<Record<string, unknown>> },
  signal: AbortSignal,
): Promise<DeviceResponse> {
  const sdk = await import("@capybara-hq/plugin-sdk");
  const proto = await import("@capybara-hq/plugin-sdk/device-protocol");
  try {
    if (!machine)
      throw new Error("This program cannot serve the machine lifecycle; update capybara-device");
    if (req.op === "settings") {
      machine.settings?.(req.args as unknown as DeviceSettings);
      return { type: "res", id: req.id, ok: true, result: null };
    }
    if (
      (req.op === "create" || req.op === "resume") &&
      (req.args.rules as OperationRules).privateHosts.length
    )
      throw new sdk.SandboxScopeDeniedError("This device has no baseline private host approvals");
    if (req.op === "create" || req.op === "resume")
      return {
        type: "res",
        id: req.id,
        ok: true,
        result: proto.parseOpResult(req.op, await machine[req.op](signal)),
      };
    if (req.op !== "suspend" && req.op !== "destroy")
      throw new proto.DeviceProtocolError("Unknown control");
    await machine[req.op](signal);
    return { type: "res", id: req.id, ok: true, result: null };
  } catch (error) {
    return {
      type: "res",
      id: req.id,
      ok: false,
      error: {
        kind: machineControlErrorKind(sdk, error),
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}
