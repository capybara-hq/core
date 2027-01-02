import type { LocalRestartHint } from "@capybara-hq/plugin-sdk";

// Negotiation and lease validation belong to the gateway transport. A
// matching route alone cannot authorize a restart or discharge any work.
type Route = Readonly<{
  machineId: string;
  connectionId: string;
  programRunId: string;
  bootId: string;
  hint?: LocalRestartHint | undefined;
  maxFrameBytes: number;
}>;

export interface RestartTargets {
  restart(deviceId: string, machineId: string): Promise<Route | null>;
}
