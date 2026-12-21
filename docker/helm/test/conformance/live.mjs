import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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
  // Every live replica must have converged before a request can hit any of them.
  const query = `SELECT count(*) > 0 AND bool_and(coalesce(
    i.state='available' AND s.state='loaded' AND s.serving_sha256 IS NOT NULL
    AND s.heartbeat_at > now()-interval '1 minute'
    AND p.value->>'placement'='isolated' AND p.value->>'version'=s.version AND s.serving_sha256=s.sha256, false))
    FROM capybara.extension_replica_isolation i
    CROSS JOIN (VALUES ('model-fake'), ('object-store-s3'), ('h3-probe')) AS expected(plugin)
    LEFT JOIN capybara.extension_replica_status s
      ON s.replica_id=i.replica_id AND s.plugin=expected.plugin
    LEFT JOIN LATERAL jsonb_array_elements(i.placement) p ON p.value->>'plugin'=expected.plugin
    WHERE i.heartbeat_at > now()-interval '1 minute'`;
  return sqlTrue(query);
}

function replied(nonce) {
  const { ORG } = process.env;
  assert(/^[a-f0-9-]{36}$/.test(ORG) && /^[a-f0-9-]{36}$/.test(nonce));
  return sqlTrue(
    `SELECT EXISTS(SELECT 1 FROM plugin_h3_probe.receipts WHERE org_id='${ORG}' AND nonce='reply-${nonce}')`,
  );
}

function sqlTrue(query) {
  return (
    execFileSync(
      "kubectl",
      [
        "-n",
        NS,
        "exec",
        "statefulset/postgres",
        "--",
        "psql",
        "-U",
        "capybara",
        "-d",
        "capybara",
        "-Atqc",
        query,
      ],
      options,
    ).trim() === "t"
  );
}

// Signed URLs and form fields stay in memory. Only the test web proxy receives them.
async function proxy(signed, init) {
  const url = new URL(signed);
  assert(url.origin === "http://localhost:3000" && url.pathname.startsWith("/capybara/"));
  const response = await fetch(WEB + url.pathname + url.search, {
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
  assert(method === "POST" || method === "PUT");
  let body = new Blob([value], { type: contentType });
  if (method === "POST") {
    const form = new FormData();
    for (const [key, v] of Object.entries(upload.fields ?? {})) form.append(key, v);
    form.append("file", body, name);
    body = form;
  }
  await proxy(upload.url, { method, headers, body });
  const item = `${path}/${file.id}`;
  request("POST", `${item}/finalize`, {});
  return (await proxy(request("GET", `${item}/download`, undefined, true))).text();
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
