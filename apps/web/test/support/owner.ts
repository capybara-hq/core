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

export const ownerDevice = (outsideSandbox = true, id = "e1") => ({
  device: { id, available: true, provider: { declarations: { owner: true, outsideSandbox } } },
});
export const grantRoutes = (base: string) => ({
  ...ownerRoutes(base),
  [`GET ${base}`]: () => json(200, ownerDevice(true, base.split("/").at(-1))),
});
export const outsideRow = (revision: number, revokedAt: string | null) => ({
  id: "consent",
  revision,
  kind: "outsideSandbox",
  service: null,
  filesDigest: null,
  revokedAt,
});
