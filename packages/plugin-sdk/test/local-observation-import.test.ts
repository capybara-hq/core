import { expect, it, vi } from "vitest";

// The local daemon only needs binary observation frames. Loading the dial-in schemas
// would pull their validators into the bundle and exceed the inline upload budget.
vi.mock("../src/dial-in.js", () => {
  throw new Error("Observation frames must be usable without the dial-in schemas");
});

it("decodes observation frames independently of the dial-in schemas", async () => {
  const { decodeLocalObservationKernelFrame } = await import("../src/local-observation.js");
  expect(() => decodeLocalObservationKernelFrame(new Uint8Array(), 1024)).toThrow(
    "Invalid local observation frame",
  );
});
