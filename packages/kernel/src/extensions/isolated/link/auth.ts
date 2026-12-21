import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { boundPodIdentity } from "../../../kubernetes/bound-identity.js";
import type { KubernetesClient } from "../../../kubernetes/client.js";

const lane = z.string().min(1).max(256);
export const helloSchema = z.union([
  z.strictObject({ lane, stream: z.enum(["package", "rpc"]), token: z.string().min(1) }),
  z.strictObject({
    lane,
    stream: z.enum(["pg", "diag"]),
    secret: z.string().regex(/^[a-f0-9]{64}$/),
  }),
]);
export type Hello = z.infer<typeof helloSchema>;
export interface LinkAuthority {
  client: Pick<KubernetesClient, "createTokenReview">;
  namespace: string;
}
export interface LaneIdentity {
  lane: string;
  podName: string;
  podUid: string;
}
const audience = "capybara-sandbox";
export async function authenticate(
  { client, namespace }: LinkAuthority,
  expected: LaneIdentity,
  token: string,
  signal: AbortSignal,
) {
  const status = await client.createTokenReview({ token, audiences: [audience] }, { signal });
  const pod = boundPodIdentity(status, { namespace, audience, serviceAccount: "capybara-sandbox" });
  return (
    !signal.aborted &&
    !status.error &&
    pod?.podName === expected.podName &&
    pod?.podUid === expected.podUid
  );
}
export function matches(secret: Buffer | undefined, candidate: string) {
  return secret !== undefined && timingSafeEqual(secret, Buffer.from(candidate, "hex"));
}
