const observations = [
  undefined,
  { state: "verified", plugin: "object-store-s3", version: "1.0.0" },
  { state: "unavailable", plugin: "object-store-s3" },
] as const;

// Even a contradictory response must never turn broken general isolation into personal mode.
export const isolationCases = (
  ["not_configured", "available", "failing", "unknown"] as const
).flatMap((state) =>
  observations.map((personalStorage) => ({
    state,
    personalStorage,
    expected: state === "not_configured" ? personalStorage?.state : undefined,
  })),
);
