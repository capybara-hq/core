import type { E2bCreateBackend } from "../../sandbox/e2b-create.js";
import type { BoundDeviceCall } from "../../sandbox/provider-dispatch.js";
import { decodeAgentBytes } from "../../sandbox/provider-transports/e2b-agent.js";
import { serviceRelay as relay, serviceWork as work } from "./agent-services.js";
import type { DeviceCall } from "./codecs/device-provider.js";
import type { e2bInstance } from "./e2b-lifecycle.js";

export { checkViewer } from "./agent-services.js";

type VM = NonNullable<Awaited<ReturnType<typeof e2bInstance>>>;

export const serviceRelay = relay.bind(null, decodeAgentBytes);

export function serviceWork(
  vm: VM,
  bound: BoundDeviceCall,
  backend: E2bCreateBackend,
  writer: string,
  call: DeviceCall,
) {
  return work(
    decodeAgentBytes,
    vm,
    bound,
    {
      admitService: (accountId, name, tag) =>
        backend.admitService(bound, writer, accountId, name, tag),
      serviceStopped: (name) => backend.serviceStopped(bound, writer, name),
    },
    call,
  );
}
