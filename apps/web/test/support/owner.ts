import { json } from "./api";
export const machine = {
  machineId: "m1",
  ceiling: { epoch: "enrolled", revision: 1, outsideSandbox: true, hostServices: true },
  pending: false,
  consents: [],
};
export const ownerRoutes = (base: string) => ({
  [`GET ${base}/machine-consents`]: () => json(200, machine),
  [`GET ${base}/host-decisions`]: () => json(200, { pending: [] }),
  [`GET ${base}/delegations`]: () => json(200, { delegations: [] }),
});
