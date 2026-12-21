import assert from "node:assert/strict";

// Match the chart's path-style proxy. Preserve the original signed query verbatim.
export function signedTarget(web, method, signed) {
  const url = new URL(signed);
  assert(url.origin === web && !url.username && !url.password && !url.hash);
  const path = url.pathname;
  if (method === "POST") assert(path === "/capybara" || path === "/capybara/");
  else {
    assert(method === "GET" && /^\/capybara\/[^/]/.test(path));
    assert(!/%2f|%5c/i.test(path));
  }
  return signed;
}

const expected = { api: 1, worker: 1, gateway: 2 };
const plugins = ["model-fake", "object-store-s3", "h3-probe"];
// H3 uses extensionHost.reconcileIntervalSeconds's default. Mirror replicaStaleSeconds.
const fresh = (age) => Number.isFinite(age) && age < 3 * 60;

export function converged(pods, rows) {
  const current = pods.filter((p) => !p.metadata.deletionTimestamp);
  const role = (p) => p.metadata.labels["app.kubernetes.io/component"];
  if (new Set(current.map((p) => p.metadata.name)).size !== 4 || current.length !== 4) return false;
  if (
    !Object.entries(expected).every(
      ([name, count]) => current.filter((p) => role(p) === name).length === count,
    )
  )
    return false;
  return current.every(({ metadata, status }) => {
    if (
      status?.phase !== "Running" ||
      !status.conditions?.some((c) => c.type === "Ready" && c.status === "True")
    )
      return false;
    // newReplicaId() appends the PID and three random bytes to the hostname.
    const reports = rows.filter(
      (r) =>
        r.replica.replace(/-\d+-[a-f0-9]{6}$/, "") === metadata.name &&
        r.replica !== metadata.name &&
        fresh(r.isolationAge),
    );
    return (
      new Set(reports.map((r) => r.replica)).size === 1 &&
      reports.length === plugins.length &&
      plugins.every((plugin) =>
        reports.some(
          (r) =>
            r.plugin === plugin &&
            fresh(r.statusAge) &&
            r.available === true &&
            r.loaded === true &&
            r.isolated === true,
        ),
      )
    );
  });
}
