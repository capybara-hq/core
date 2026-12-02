import { Inject, Injectable } from "@nestjs/common";
import { PermissionFacts } from "../sandbox/permission-facts.js";

/** Why the host gate is closed for a device ({@link HostServiceGate.refusal}). */
export type HostGateRefusal = "outside_sandbox_off" | "reach_capped";

/**
 * The host gate (local agents spec, call 1): a host service runs on the whole machine, outside the
 * device sandbox, so it is admitted only where running outside the sandbox is allowed for the
 * device: the platform and org ceilings and the provider's support (the owner's own setting on
 * the machine) all allow it (`box.outsideSandbox` of the effective device sandbox). Read live on
 * every admission (PG, no cache). The #1194 project reach caps join as `reach_capped` (plan Task 8).
 */
@Injectable()
export class HostServiceGate {
  constructor(
    @Inject(PermissionFacts)
    private readonly facts: Pick<PermissionFacts, "deviceSandboxFacts">,
  ) {}

  /** Null when host services may run on the device now; otherwise why not. */
  async refusal(orgId: string, deviceId: string): Promise<HostGateRefusal | null> {
    const facts = await this.facts.deviceSandboxFacts(orgId, deviceId);
    return facts.box.outsideSandbox ? null : "outside_sandbox_off";
  }
}
