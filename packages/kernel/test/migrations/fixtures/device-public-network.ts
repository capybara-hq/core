// Literal compact UTF-8 JSON and SHA-256, independent of both the SQL and runtime serializers.
// The input deliberately differs from the hashed representation in key and array order.
export const conversions = [
  {
    name: "configured",
    input: {
      allowHosts: ["z.example.com", "a.example.com", "*.example.com", "a.example.com"],
      orgHosts: "within",
      egress: "allowlist",
      network: {
        ceiling: { kind: "deployment-setting" },
        default: { kind: "configured", value: "open" },
      },
      projectReach: "paths",
      allowedProfiles: ["full-access", "approve-for-me", "request-approval"],
      outsideSandbox: { value: "off", kind: "configured" },
      version: 3,
    },
    v3: {
      bytes:
        '{"version":3,"outsideSandbox":{"kind":"configured","value":"off"},"allowedProfiles":["request-approval","approve-for-me","full-access"],"projectReach":"paths","network":{"default":{"kind":"configured","value":"open"},"ceiling":{"kind":"deployment-setting"}},"egress":"allowlist","orgHosts":"within","allowHosts":["*.example.com","a.example.com","z.example.com"]}',
      hash: "2e63074a1d5e9918c886e6c1a0c2a38a503cf3792f29320f3668b713a48fa11a",
    },
    baseline: {
      bytes:
        '{"version":4,"allowedProfiles":["request-approval","approve-for-me","full-access"],"network":{"mode":{"kind":"deployment-setting"},"hosts":{"kind":"deployment-setting"}}}',
      hash: "f902443c865db2573483383321f57a0df8bc38ab68610e768b2f9c4c699f93ae",
    },
  },
  {
    name: "absent",
    input: {
      allowHosts: [],
      orgHosts: "extend",
      egress: "none",
      network: {
        ceiling: { kind: "configured", value: "allowlist" },
        default: { kind: "deployment-setting" },
      },
      outsideSandbox: { kind: "deployment-setting" },
      version: 3,
    },
    v3: {
      bytes:
        '{"version":3,"outsideSandbox":{"kind":"deployment-setting"},"network":{"default":{"kind":"deployment-setting"},"ceiling":{"kind":"configured","value":"allowlist"}},"egress":"none","orgHosts":"extend","allowHosts":[]}',
      hash: "bd8ee3dc60841d964454c025a2ae1d60462cd12f077026b0d531d6e82be49861",
    },
    baseline: {
      bytes:
        '{"version":4,"network":{"mode":{"kind":"deployment-setting"},"hosts":{"kind":"deployment-setting"}}}',
      hash: "9f139e47cb376d045b7c87b4caea982942ae00570c1c14bad082c9ae5cf4638a",
    },
  },
  {
    name: "subset",
    input: {
      allowHosts: ["z.example.com", "a.example.com", "*.example.com", "a.example.com"],
      orgHosts: "within",
      egress: "allowlist",
      network: {
        ceiling: { kind: "deployment-setting" },
        default: { kind: "configured", value: "open" },
      },
      allowedProfiles: ["full-access", "request-approval"],
      outsideSandbox: { value: "off", kind: "configured" },
      version: 3,
    },
    v3: {
      bytes:
        '{"version":3,"outsideSandbox":{"kind":"configured","value":"off"},"allowedProfiles":["request-approval","full-access"],"network":{"default":{"kind":"configured","value":"open"},"ceiling":{"kind":"deployment-setting"}},"egress":"allowlist","orgHosts":"within","allowHosts":["*.example.com","a.example.com","z.example.com"]}',
      hash: "5b28ae773a10be2e98208a65051be87c5ba28415c15967e50f1bfe1e779c4d99",
    },
    baseline: {
      bytes:
        '{"version":4,"allowedProfiles":["request-approval","full-access"],"network":{"mode":{"kind":"deployment-setting"},"hosts":{"kind":"deployment-setting"}}}',
      hash: "c574aba10e0924c4f05a8f3f9e90e75a0b418b2533dc7c0c471684944b2f7f75",
    },
  },
] as const;

// A later activation can configure either network field independently.
export const activeV4 = {
  modeOnly: {
    bytes:
      '{"version":4,"network":{"mode":{"kind":"configured","value":"open"},"hosts":{"kind":"deployment-setting"}}}',
    hash: "dbeef3e462baaee8c40981baeaa5c66f52931082c7634888233357a2e4985534",
  },
  hostsOnly: {
    bytes:
      '{"version":4,"network":{"mode":{"kind":"deployment-setting"},"hosts":{"kind":"configured","value":["*.example.com","a.example.com"]}}}',
    hash: "578aaa2eae7b6765bb4e5f63e2b53229ccfca4f91afb58d3b46cc1225335b29e",
  },
} as const;

// The empty projection is 216 bytes. Each quoted host adds 26 bytes including
// its separator, except the first. Pad only the first label to hit the boundary.
export function largeV3(size: 65536 | 65537) {
  const allowHosts = Array.from({ length: 2512 }, (_, i) => {
    const width = i === 0 ? 11 + size - 65527 : 11;
    return `${String(i).padStart(4, "0").padEnd(width, "a")}.example.com`;
  });
  const bytes = conversions[1].v3.bytes.replace("[]", JSON.stringify(allowHosts));
  const hash =
    size === 65536
      ? "64cba88baf6e02d093e47b75ffaebf2e28f1d13245e5dd5430d39c5d565af604"
      : "7eaaf5318be5958594b327f3ad61c9c73c751b4f323cab272c87c41c39d251b6";
  return { bytes, hash };
}

// Both raw counts normalize to this single host. Only the pre-normalization limit differs.
export const singleHostV3 = {
  bytes:
    '{"version":3,"outsideSandbox":{"kind":"deployment-setting"},"network":{"default":{"kind":"deployment-setting"},"ceiling":{"kind":"configured","value":"allowlist"}},"egress":"none","orgHosts":"extend","allowHosts":["x.example"]}',
  hash: "5c555a9d5255d9f221813e2147baebddcd535e8d036e51cb08da1fca87cfa971",
} as const;
