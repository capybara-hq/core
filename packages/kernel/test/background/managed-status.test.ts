import { expect, it } from "vitest";
import { statusEnd } from "../../src/background/managed.js";

it("records the task timeout code only for a confirmed timeout and keeps merge evidence", () => {
  expect(statusEnd({ state: "exited", exitCode: null, timedOut: true, droppedCount: 1 })).toEqual({
    status: "timed_out",
    exitCode: 124,
    merge: { droppedCount: 1 },
  });
  expect(statusEnd({ state: "exited", exitCode: 124 })).toEqual({
    status: "failed",
    exitCode: 124,
  });
  expect(statusEnd({ state: "exited", exitCode: null })).toEqual({
    status: "lost",
    lostReason: "supervision_lost",
  });
});
