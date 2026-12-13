import * as net from "node:net";
import { PRIVATE_HOST_GUARD_SOURCE, privateHostSpec } from "../../src/exec/runtime-config.js";

/** The worker's predicate over `privateHosts`, with what it recorded. */
export function predicate(privateHosts: readonly string[]) {
  const recorded: Record<string, string[]> = { asks: [], privateAccess: [] };
  const make = new Function(`return ${PRIVATE_HOST_GUARD_SOURCE}`)() as (
    spec: unknown,
    n: typeof net,
    record: (list: string, host: string) => void,
  ) => (host: string, address: string, port: number) => boolean;
  const allow = make(privateHostSpec(privateHosts), net, (list, host) =>
    recorded[list]?.push(host),
  );
  return { allow, recorded };
}
