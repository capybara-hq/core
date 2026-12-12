import { apiFetch } from "../api";
import {
  type Delegation,
  deviceBase,
  type MachineKeys,
  type SigningKey,
  type SigningRequest,
  signingBase,
} from "../signing";
import { defineQuery } from "./define";
import { keys } from "./keys";
export const signingKeysQuery = (org: string) =>
  defineQuery({
    key: keys.org(org).signingKeys(),
    fn: () => apiFetch<{ keys: SigningKey[] }>(`${signingBase(org)}/signing-keys`),
    freshness: "live",
  });
function deviceSigning<T>(org: string, id: string, part: string) {
  return defineQuery({
    key: keys.org(org).deviceSigning(id, part),
    fn: () => apiFetch<T>(`${deviceBase(org, id)}/${part}`),
    freshness: "live",
  });
}
export const machineKeysQuery = (org: string, id: string) =>
  deviceSigning<MachineKeys>(org, id, "machine-consents");
export const delegationsQuery = (org: string, id: string) =>
  deviceSigning<{ delegations: Delegation[] }>(org, id, "delegations");
export const requestsQuery = (org: string, id: string) =>
  deviceSigning<{ signingRequests: SigningRequest[] }>(org, id, "signing-requests");
