import { describe, expect, it } from "vitest";
import { KERNEL_PURPOSES } from "../../src/models/purposes.js";

describe("kernel model purposes", () => {
  it.each(KERNEL_PURPOSES)(
    "provides a nonempty Chinese and English description for $purpose",
    (purpose) => {
      expect(purpose).toHaveProperty("description.zh", expect.stringMatching(/\S/));
      expect(purpose).toHaveProperty("description.en", expect.stringMatching(/\S/));
    },
  );
});
