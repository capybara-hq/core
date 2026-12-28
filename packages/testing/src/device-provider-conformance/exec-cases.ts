import assert from "node:assert/strict";
import { type ExecResult, isSandboxGoneError, parseExecResult } from "@capybara-hq/plugin-sdk";
import { parseOpResult } from "@capybara-hq/plugin-sdk/device-protocol";
import {
  assertKill,
  expectRejects,
  isRefusal,
  makeGone,
  newTag,
  output,
  readExecStatus,
  readText,
  signal,
  until,
} from "./helpers.js";
import type { Case } from "./types.js";

const foregroundOutput = "printf 'foreground-out\\nlast'; printf 'foreground-err\\nend' >&2";

function assertForegroundOutput(r: ExecResult) {
  assert.equal(r.stdout, "foreground-out\nlast", "foreground stdout must be complete");
  assert.equal(r.stderr, "foreground-err\nend", "foreground stderr must be complete");
  assert.equal(r.truncated, false, "small foreground streams must not be truncated");
}

export const execCases: Case[] = [
  {
    name: "foreground nonzero exit preserves both streams",
    async run(env) {
      const r = await env.exec(`${foregroundOutput}; exit 3`);
      assert.equal(r.exitCode, 3);
      assert.equal(r.timedOut, false);
      assertForegroundOutput(r);
    },
  },
  {
    name: "foreground timeout preserves both streams without an exit code",
    async run(env) {
      const req = env.request(`${foregroundOutput}; exec sleep 60`);
      req.timeoutMs = 1000;
      const deadline = performance.now() + req.timeoutMs;
      const r = parseExecResult(await env.provider.exec(env.h, req, signal()));
      assert.equal(r.exitCode, null, "a timed out command cannot report a normal exit");
      assert.equal(r.timedOut, true);
      assert(performance.now() >= deadline, "premature foreground timeout");
      assertForegroundOutput(r);
    },
  },
  {
    name: "foreground kill preserves both streams and fences replay",
    async run(env) {
      const { provider, h, scratch } = env;
      const marker = `${scratch}/started`;
      // Publish readiness after writing both streams. A duplicate invocation records
      // its effect even if the provider subsequently returns a cached result or refuses.
      const req = env.request(
        `mkdir -p '${scratch}'; if test -f '${marker}'; then printf x >> '${marker}'; exit 1; fi; ${foregroundOutput}; printf x > '${marker}'; exec sleep 60`,
      );
      const running = provider.exec(h, req, signal());
      running.catch(() => {});
      await until("foreground output before kill", async () =>
        (await readText(env, marker)) === "x" ? true : undefined,
      );
      const reply = await provider.kill(h, { tags: [req.tag] }, signal());
      assertKill(parseOpResult("kill", reply), [req.tag], [req.tag], "foreground kill");
      const r = parseExecResult(await running);
      assert.equal(r.exitCode, null);
      assert.equal(r.timedOut, false, "a killed command did not time out");
      assertForegroundOutput(r);
      const status = await readExecStatus(provider, h, req.tag);
      assert.equal(status.state, "exited");
      assert.equal(status.exitCode, null);
      // A retained result or a definitive refusal is safe. Neither can run the command again.
      await provider.exec(h, req, signal()).then(
        (replay) =>
          assert.deepEqual(
            parseExecResult(replay),
            r,
            "a replay must preserve the terminal result",
          ),
        (error) => {
          if (!isRefusal(error)) throw error;
        },
      );
      assert.equal(await readText(env, marker), "x", "a killed command must never run again");
    },
  },
  {
    name: "abort kills",
    async run(env) {
      await env.exec(`mkdir -p '${env.scratch}'`);
      const tag = newTag();
      const ac = new AbortController();
      const childFile = `${env.scratch}/cap-child`;
      const parentFile = `${env.scratch}/cap-parent`;
      const running = env.provider.exec(
        env.h,
        env.request(
          `sh -c 'sleep 30 & echo $! > ${childFile}; echo $$ > ${parentFile}; wait'`,
          {},
          tag,
        ),
        ac.signal,
      );
      running.catch(() => {});
      const pidIn = async (path: string) => {
        const f = await env.provider.readFile(
          env.h,
          { path, maxBytes: 64, rules: env.rules() },
          signal(),
        );
        const pid = f === null ? "" : new TextDecoder().decode(f.data).trim();
        return /^\d+$/.test(pid) ? pid : undefined;
      };
      const [child, parent] = await until("the command and its child to run", async () => {
        const c = await pidIn(childFile);
        const p = await pidIn(parentFile);
        return c !== undefined && p !== undefined ? [c, p] : undefined;
      });
      const status = await readExecStatus(env.provider, env.h, tag);
      assert.equal(status.state, "running", "a running exec's tag answers running");
      const processes = [
        ["the command", parent],
        ["the process it spawned", child],
      ] as const;
      const probe = (pid: string) => env.exec(`kill -0 ${pid}`);
      for (const [what, pid] of processes) {
        const alive = await probe(pid);
        assert(
          alive.exitCode === 0 && !alive.timedOut,
          `kill -0 must see ${what} before abort: ${output(alive)}`,
        );
      }
      const t0 = Date.now();
      ac.abort(new Error("conformance abort"));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<"late">((resolve) => {
        timer = setTimeout(() => resolve("late"), 5_000);
      });
      const first = await Promise.race([running, late]);
      clearTimeout(timer);
      assert(first !== "late", "an aborted exec returns within 5 s");
      const r = parseExecResult(first);
      assert(Date.now() - t0 < 5_000, "an aborted exec returns within 5 s");
      assert.equal(r.exitCode, null, "an aborted exec has no exit code");
      assert.equal(r.timedOut, false, "an aborted exec did not time out");
      const after = await readExecStatus(env.provider, env.h, tag);
      assert.equal(after.state, "exited", "the aborted command must be exited on return");
      for (const [what, pid] of processes) {
        await until(
          `${what} (pid ${pid}) to be killed`,
          async () => {
            const check = await probe(pid);
            return !check.timedOut && check.exitCode !== null && check.exitCode !== 0
              ? true
              : undefined;
          },
          5_000,
        );
      }
    },
  },
  {
    name: "gone",
    async run(env) {
      await makeGone(env);
      const gone = (what: string, call: () => Promise<unknown>) =>
        expectRejects(
          `${what} on a destroyed instance`,
          call,
          isSandboxGoneError,
          "SandboxGoneError",
        );
      await gone("exec", () => env.provider.exec(env.h, env.request("true"), signal()));
      await gone("backgroundStatus", () => readExecStatus(env.provider, env.h, newTag()));
      await gone("backgroundTail", () =>
        env.provider.backgroundTail(
          env.h,
          { tag: newTag(), fromByte: 0, maxBytes: 1024 },
          signal(),
        ),
      );
    },
  },
];
