import type { DeviceProvider } from "@capybara-hq/plugin-sdk";
import type { BoundDeviceCall } from "../provider-dispatch.js";

export type DeviceMethod =
  | Exclude<keyof DeviceProvider, "declarations" | "dialIn">
  | `dialIn.${keyof NonNullable<DeviceProvider["dialIn"]>}`;

/** An enrollment is checked again at dispatch, even for a retried stop. */
export type StopObligation =
  | {
      readonly kind: "kill";
      readonly operationId: string;
      readonly executionId: string;
      readonly tag: string;
    }
  | {
      readonly kind: "stopTree";
      readonly service: string;
      readonly placementId: string;
      readonly treeId: string;
    }
  | {
      readonly kind: "stopHostService";
      readonly service: string;
      readonly placementId: string;
      readonly machineId: string;
    }
  | { readonly kind: "stopService"; readonly service: string }
  | { readonly kind: "shutdown" };

/** A verified host binding. A persisted command identity alone cannot supply this. */
export interface StopTarget {
  readonly orgId: string;
  readonly provider: string;
  readonly deviceId: string;
  readonly instanceId: string;
  readonly generation: string;
  readonly obligation: StopObligation;
  readonly owedAtMs: number;
  readonly transport:
    | { readonly kind: "local"; readonly machineId: string; readonly connectionId: string }
    | {
        readonly kind: "docker" | "e2b";
        readonly allocationId: string;
        readonly deploymentId: string;
        readonly engineId: string;
        readonly resourceId: string;
        readonly cleanupCredentialRef: string;
      };
  readonly check: () => Promise<void>;
}

/** Only the host verifier can attest exclusion of future starts and descendant exit. */
export interface StopEvidence {
  readonly target: StopTarget;
  readonly descendantsExited: true;
  readonly admissionFenced: true;
}

/** Each builder specializes the steps, reference tuples and safe response projection.
 * The host selects the method and owns the reviewed inputs outside the step envelope. */
export interface DeviceTransport<
  Method extends DeviceMethod,
  Step extends { readonly step: string; readonly localIds: readonly string[] },
  Projection,
> {
  readonly dispatch: (call: BoundDeviceCall<Method>, step: Step) => Promise<Projection>;
}

/** Independent of registration, revision, ordinary admission and work credentials. */
export interface StopTransport {
  readonly stop: (target: StopTarget, signal: AbortSignal) => Promise<StopEvidence>;
}

/** Independent identity projections from the allocation ledger and the original stop. */
export type CloudStopIdentity = Pick<StopTarget, "orgId" | "provider" | "deviceId" | "generation"> &
  Pick<
    Extract<StopTarget["transport"], { kind: "docker" | "e2b" }>,
    "deploymentId" | "engineId" | "resourceId" | "allocationId"
  >;
