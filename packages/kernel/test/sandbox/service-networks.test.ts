import { describe, expect, it } from "vitest";
import { networkJob } from "../../src/sandbox/service-networks.js";

describe("Browser network delivery", () => {
  it("has one deterministic job per fenced service replacement", () => {
    const data = {
      orgId: "org",
      deviceId: "a:b",
      generation: "c9cf9ad4-66c3-4086-bcfb-e91226a71578",
    };
    const job = networkJob(data);
    expect(job.jobId).not.toContain(":");
    expect(job).toEqual(networkJob(data));
    expect(job.jobId).not.toBe(networkJob({ ...data, generation: "new" }).jobId);
    expect(job.data).toEqual(data);
  });
});
