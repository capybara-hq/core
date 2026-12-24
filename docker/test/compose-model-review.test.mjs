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

test("requires exactly one Echo attempt ending in an authorization failure", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "model-review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const check = (events, mismatch) => review(join(dir, "events.json"), events, mismatch);
  check([call, auth]);
  check([call, network], "refusal");
  for (const end of [auth, network]) check([call, call, end], "attempt count");
  check([auth], "attempt count");
  check([call, call, call, network], "attempt count");
  for (const field of ["provider", "model"]) {
    const wrong = { ...call, payload: { ...call.payload, [field]: "canary" } };
    check([wrong, auth], field);
    check([call, wrong, network], "attempt count");
  }
  for (const payload of [target, { ...target, fallback: true }]) {
    const wrong = { ...call, payload };
    check([wrong, auth], "fallback");
    check([call, wrong, network], "attempt count");
  }
  check([call], "refusal");
  check([call, auth, network], "refusal");
  check([call, failed("model.timeout")], "refusal");
  check([call, failed("canary")], "refusal");
  for (const type of ["assistant_message", "run_finished", "run_aborted"]) {
    check([call, { type }, auth], "turn");
  }
});

test("prepares the isolated org and names both kinds of conversation before sending", () => {
  const tls = readFileSync(new URL("./compose-model-tls.bash", import.meta.url), "utf8");
  const smoke = readFileSync(new URL("./compose-smoke.sh", import.meta.url), "utf8");
  function ordered(script, ...steps) {
    let offset = 0;
    for (const step of steps) {
      const index = script.indexOf(step, offset);
      assert.ok(index >= 0, step);
      offset = index + step.length;
    }
  }
  const create = 'api POST "$BASE/conversations"';
  const send = 'api POST "$BASE/conversations/$CONV/messages"';
  const name = 'model_manual_title "$CONV"';
  ordered(
    tls,
    'api PATCH "$BASE/conversations/$1"',
    'node "$REVIEW_HELPER" manual-title',
    'api PATCH "$BASE/settings"',
    'node "$REVIEW_HELPER" suggestions-off',
    create,
    name,
    send,
  );
  ordered(
    smoke,
    "for n in 1 2 3 4; do",
    create,
    `if [ -n "$ISOLATION_ENV" ]; then ${name}; fi`,
    send,
  );
});

test("requires the smoke org opt-out and a manual title on the exact conversation", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "model-setup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "response.json");
  function verify(mode, body, expected) {
    writeFileSync(file, JSON.stringify(body));
    const result = spawnSync(
      process.execPath,
      ["compose-model-review.mjs", mode, file, "chat", "org"],
      { cwd: import.meta.dirname, encoding: "utf8" },
    );
    assert.equal(result.status, expected);
    assert.equal(result.stdout, "");
    assert.ok(!result.stderr.includes("canary"));
  }
  verify("suggestions-off", { settings: { promptSuggestions: "off" } }, 0);
  for (const promptSuggestions of [undefined, "on", false, "canary"]) {
    verify("suggestions-off", { settings: { promptSuggestions } }, 1);
  }
  verify("suggestions-off", { deployment: { promptSuggestions: "off" } }, 1);

  const chat = { id: "chat", orgId: "org", title: "Compose Echo", titleSource: "manual" };
  verify("manual-title", { conversation: chat }, 0);
  for (const patch of [
    { id: "canary" },
    { orgId: "canary" },
    { title: null, titleSource: null },
    { title: "canary" },
    { titleSource: "generated" },
    { titleSource: undefined },
  ]) {
    verify("manual-title", { conversation: { ...chat, ...patch } }, 1);
  }
});

test("the traffic guard requires exactly one additional valid request per approved turn", () => {
  // Exercise the Node expression used inside the model container with an in-memory count file.
  const script = readFileSync(new URL("./compose-model-tls.bash", import.meta.url), "utf8");
  const guard = script.match(/docker exec "\$MODEL_CONTAINER" node -e '([^']+)' "\$1"/)?.[1];
  assert.ok(guard);
  function traffic(expected, rows) {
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
        argv: ["node", String(expected)],
        exit(code) {
          status = code;
        },
      },
    });
    assert.equal(reads, 1);
    return status;
  }
  assert.equal(traffic(0, ""), 0);
  for (const rows of ["ok\n", "invalid\n", "ok\n200\n", "invalid\n400\n"]) {
    assert.equal(traffic(0, rows), 1);
  }
  const request = "ok\n200\n";
  assert.equal(traffic(1, request.repeat(3)), 1);
  for (let turn = 1; turn <= 4; turn++) {
    const exact = request.repeat(turn);
    assert.equal(traffic(turn, exact), 0);
    assert.equal(traffic(turn, request.repeat(turn - 1)), 1);
    assert.equal(traffic(turn, exact + request), 1);
    assert.equal(traffic(turn, exact + "invalid\n400\n"), 1);
  }
});
