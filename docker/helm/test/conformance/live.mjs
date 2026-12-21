import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { converged, signedTarget } from "./checks.mjs";
import { run } from "./protocol.mjs";

const { JAR, WEB, BASE, NS } = process.env;
const options = {
  encoding: "utf8",
  stdio: ["pipe", "pipe", "pipe"],
  timeout: 95000,
  maxBuffer: 8 * 1024 * 1024,
};

function request(method, path, body, download = false) {
  const upload = path === "/api/v1/admin/catalog/import/file";
  const args = [
    "-q",
    "-s",
    "--max-time",
    "90",
    "-X",
    method,
    "-b",
    JAR,
    "-c",
    JAR,
    "-H",
    "x-capybara-csrf: 1",
  ];
  if (upload)
    args.push(
      "-H",
      "content-type: application/octet-stream",
      "--data-binary",
      `@${process.argv[2]}`,
    );
  else if (body) args.push("-H", "content-type: application/json", "--data-binary", "@-");
  if (download) args.push("-o", "/dev/null", "-w", "%{redirect_url}");
  else args.push("--fail", "-w", "\n%{http_code}");
  const result = execFileSync("curl", [...args, WEB + path], {
    ...options,
    input: JSON.stringify(body),
  });
  if (download) return result;
  const status = result.slice(-3);
  assert(/^2[0-9]{2}$/.test(status));
  const response = result.slice(0, -4);
  return response ? JSON.parse(response) : null;
}

function ready() {
  const selector =
    "app.kubernetes.io/instance=capybara,app.kubernetes.io/component in (api,worker,gateway)";
  const { items } = JSON.parse(
    execFileSync("kubectl", ["-n", NS, "get", "pods", "-l", selector, "-o", "json"], {
      ...options,
      timeout: 10000,
    }),
  );
  // Measure both ages on the database clock. A missing report must not shrink the expected set.
  const rows = sql(`SELECT coalesce(json_agg(json_build_object(
    'replica', i.replica_id, 'plugin', s.plugin,
    'isolationAge', extract(epoch from clock_timestamp()-i.heartbeat_at),
    'statusAge', extract(epoch from clock_timestamp()-s.heartbeat_at),
    'available', i.state='available' AND i.failed_check IS NULL,
    'loaded', s.state='loaded' AND s.serving_sha256=s.sha256,
    'isolated', p.value->>'placement'='isolated' AND p.value->>'version'=s.version
  )), '[]'::json)
  FROM capybara.extension_replica_isolation i
  LEFT JOIN capybara.extension_replica_status s ON s.replica_id=i.replica_id
    AND s.plugin IN ('model-fake','object-store-s3','h3-probe')
  LEFT JOIN LATERAL jsonb_array_elements(i.placement) p ON p.value->>'plugin'=s.plugin`);
  return converged(items, JSON.parse(rows));
}

function replied(nonce) {
  const { ORG } = process.env;
  assert(/^[a-f0-9-]{36}$/.test(ORG) && /^[a-f0-9-]{36}$/.test(nonce));
  return (
    sql(
      `SELECT EXISTS(SELECT 1 FROM plugin_h3_probe.receipts WHERE org_id='${ORG}' AND nonce='reply-${nonce}')`,
    ) === "t"
  );
}

function sql(query) {
  return execFileSync(
    "kubectl",
    [
      "-n",
      NS,
      "exec",
      "statefulset/postgres",
      "--",
      "psql",
      "-X",
      "-U",
      "capybara",
      "-d",
      "capybara",
      "-Atqc",
      query,
    ],
    { ...options, timeout: 10000 },
  ).trim();
}

// Signed URLs and form fields stay in memory. Only the test web proxy receives them.
async function proxy(signed, init) {
  const response = await fetch(signedTarget(WEB, init.method, signed), {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  assert(response.ok);
  return response;
}

async function storage(value) {
  const path = `${BASE}/files`;
  const name = "probe.txt",
    contentType = "text/plain";
  const { file, upload } = request("POST", path, {
    name,
    contentType,
    size: Buffer.byteLength(value),
    sha256: createHash("sha256").update(value).digest("hex"),
    purpose: "library",
  });
  const { method, headers } = upload;
  assert.equal(method, "POST");
  const body = new FormData();
  for (const [key, v] of Object.entries(upload.fields ?? {})) body.append(key, v);
  body.append("file", new Blob([value], { type: contentType }), name);
  await proxy(upload.url, { method, headers, body });
  const item = `${path}/${file.id}`;
  request("POST", `${item}/finalize`, {});
  return (
    await proxy(request("GET", `${item}/download`, undefined, true), { method: "GET" })
  ).text();
}

let current = "setup";
try {
  await run(process.env, {
    api: request,
    storage,
    ready,
    replied,
    stage(name) {
      current = name;
      console.log(`Checking ${name}`);
    },
  });
  console.log("H3 deployed protocols passed");
} catch (error) {
  // Transport exceptions and assertion diffs can contain signed URLs or response bodies.
  console.error(`H3 failed at ${current}${error.status ? ` (exit ${error.status})` : ""}`);
  process.exitCode = 1;
}
