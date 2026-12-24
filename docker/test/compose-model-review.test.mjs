import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

const target = { provider: "openai-compatible", model: "smoke/echo" };
const call = { type: "model_call", payload: { ...target, fallback: false } };
const failed = (code) => ({ type: "run_failed", payload: { error: { code } } });
const auth = failed("model.auth");
const network = failed("model.network");

function review(file, events, mismatch) {
  writeFileSync(file, JSON.stringify({ events }));
  const result = spawnSync(process.execPath, ["compose-model-review.mjs", "denied", file], {
    cwd: import.meta.dirname,
    encoding: "utf8",
  });
  assert.equal(result.status, mismatch ? 1 : 0);
  if (mismatch) assert.ok(result.stderr.includes(`Smoke model mismatch: ${mismatch}`));
  assert.ok(!result.stderr.includes("canary"));
}

test("accepts only one or two Echo attempts ending in an auth or network failure", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "model-review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const check = (events, mismatch) => review(join(dir, "events.json"), events, mismatch);
  for (const end of [auth, network]) {
    check([call, end]);
    check([call, call, end]);
  }
  check([auth], "attempt count");
  check([call, call, call, network], "attempt count");
  for (const field of ["provider", "model"]) {
    const wrong = { ...call, payload: { ...call.payload, [field]: "canary" } };
    check([wrong, call, auth], field);
    check([call, wrong, network], field);
  }
  for (const payload of [target, { ...target, fallback: true }]) {
    const wrong = { ...call, payload };
    check([wrong, call, auth], "fallback");
    check([call, wrong, network], "fallback");
  }
  check([call], "refusal");
  check([call, auth, network], "refusal");
  check([call, failed("model.timeout")], "refusal");
  check([call, failed("canary")], "refusal");
  for (const type of ["assistant_message", "run_finished", "run_aborted"]) {
    check([call, { type }, network], "turn");
  }
});

test("the pre-consent traffic guard rejects every inbound request", () => {
  // Exercise the Node expression used inside the model container with an in-memory count file.
  const script = readFileSync(new URL("./compose-model-tls.bash", import.meta.url), "utf8");
  const guard = script.match(/docker exec "\$MODEL_CONTAINER" node -e '([^']+)' "\$1"/)?.[1];
  assert.ok(guard);
  for (const rows of ["", "ok\n", "invalid\n", "ok\n200\n", "invalid\n400\n"]) {
    let status = 0;
    let reads = 0;
    runInNewContext(guard, {
      console: { log() {} },
      require(name) {
        assert.equal(name, "node:fs");
        return {
          readFileSync(file) {
            assert.equal(file, "/tmp/model-count");
            reads++;
            return rows;
          },
        };
      },
      process: {
        argv: ["node", "0"],
        exit(code) {
          status = code;
        },
      },
    });
    assert.equal(reads, 1);
    assert.equal(status, rows ? 1 : 0);
  }
});
