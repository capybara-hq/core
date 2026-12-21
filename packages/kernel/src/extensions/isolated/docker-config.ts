import { z } from "zod";
import type { EnginePlacement } from "../../sandbox/device-engine-pairing/routes.js";

// A port belongs to a registry before the first slash. A tag before @ is never a pin.
export const pinnedDeviceImage = z
  .string()
  .max(255 + 72)
  .regex(
    /^(?:[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?\/)?[a-z0-9]+(?:[._/-][a-z0-9]+)*@sha256:[0-9a-f]{64}$/,
  );
const deployment = z.strictObject({
  runtime: z.enum(["runsc", "runc"]).default("runsc"),
  network: z
    .string()
    .regex(/^cap-[a-z0-9][a-z0-9_.-]{0,62}$/)
    .refine((v) => !v.startsWith("cap-device-"))
    .default("cap-sandbox"),
  sandboxImage: pinnedDeviceImage.optional(),
  deniedCidrs: z
    .array(z.union([z.cidrv4(), z.cidrv6()]))
    .max(64)
    .default([]),
  refuseOpenNetwork: z.boolean().default(false),
  volumeDriver: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/)
    .optional()
    .overwrite((v) => (v === "local" ? undefined : v)),
});
export const kubernetesDeployment = deployment.pick({
  sandboxImage: true,
  deniedCidrs: true,
  refuseOpenNetwork: true,
});

/** The isolated admission schema cannot execute the plugin's refinements. */
export function reviewedDockerConfig(value: unknown, placement: EnginePlacement["kind"]) {
  const result = deployment.safeParse(value);
  if (!result.success || (placement === "isolated" && result.data.runtime !== "runsc"))
    throw new Error(
      "Invalid Docker config. Check the network, pinned image, CIDRs and runtime. Isolation requires runsc.",
    );
  return result.data;
}
