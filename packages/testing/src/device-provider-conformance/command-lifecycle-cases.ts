import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import {
  type DeviceProvider,
  deviceExecTag,
  isFileSystemGoneError,
  isSandboxGoneError,
  parseExecResult,
  rootsOf,
  type SandboxHandle,
} from "@capybara-hq/plugin-sdk";
import { parseOpResult } from "@capybara-hq/plugin-sdk/device-protocol";
import {
  assertKill,
  checkedProvider,
  expectRejects,
  isRefusal,
  makeGone,
  newTag,
  output,
  readExecStatus,
  readText,
  signal,
  stateOf,
  until,
  waitTick,
} from "./helpers.js";
import { type Case, LIMITS, type RunEnv } from "./types.js";

/**
 * @internal A protocol-8 operation ID is a SHA-256 digest of the run, call and ordinal.
 * A protocol-9 unseen-tag tombstone cannot prove that legacy work has exited.
 */
export async function checkLegacyOperationKill(
  provider: Pick<DeviceProvider, "kill">,
  h: SandboxHandle,
) {
  const id = createHash("sha256")
    .update(JSON.stringify([randomUUID(), randomUUID(), 0]))
    .digest("hex");
  for (const when of ["legacy kill", "legacy kill retry"]) {
    let reply: Awaited<ReturnType<DeviceProvider["kill"]>>;
    try {
      reply = await provider.kill(h, { tags: [id] }, signal());
    } catch (error) {
      // An unrelated failure or ambiguous delivery cannot establish rejection.
      if (
        error instanceof Error &&
        isRefusal(error) &&
        (/\b(?:invalid|malformed|unsupported) (?:or future )?(?:(?:command|sandbox|kill|exec|legacy) )?(?:tags?|operation id)\b/i.test(
          error.message,
        ) ||
          (/\buuidv?7\b/i.test(error.message) &&
            /\b(?:invalid|malformed|must|requires?|required|expected|only|not|non)\b/i.test(
              error.message,
            )))
      )
        continue;
      throw error;
    }
    assertKill(parseOpResult("kill", reply), [], [], when);
  }
}

/** Exercise both start paths before a kill retry can cover up the loss of the tombstone. */
async function assertCancelled(env: RunEnv, tag: string) {
  const marker = `${env.scratch}/cancelled`;
  for (const method of ["exec", "startBackground"] as const) {
    await expectRejects(
      `${method} for the cancelled unseen tag`,
      () => env.provider[method](env.h, env.request(`printf x >> '${marker}'`, {}, tag), signal()),
      isRefusal,
      "a cancellation refusal",
    );
    assert.equal(await readText(env, marker), "", `${method} ran before refusing a cancelled tag`);
  }
}

function durableKillCase(paused: boolean): Case {
  return {
    name: paused
      ? "E2B keeps paused live kills owed until resume"
      : "kill durably stops live and unseen tags across restart",
    applies: ({ opts }) => !paused || opts.e2b !== undefined,
    async run(env) {
      const { provider, h } = env;
      const live = newTag();
      const unseen = newTag();
      const tags = [live, unseen];
      const path = `${env.scratch}/pid`;
      const start = env.request(
        `mkdir -p '${env.scratch}' && echo $$ > '${path}' && exec sleep 60`,
        {},
        live,
      );
      start.timeoutMs = 60_000;
      await provider.startBackground(h, start, signal());
      const pid = await until("a live command PID", async () => {
        const value = (await readText(env, path)).trim();
        return /^\d+$/.test(value) ? value : undefined;
      });
      const checkPid = async (p: DeviceProvider, expected: string) => {
        const probe = env.request(`if kill -0 ${pid}; then printf alive; else printf gone; fi`);
        const result = parseExecResult(await p.exec(h, probe, signal()));
        assert(
          result.exitCode === 0 && !result.timedOut && result.stdout === expected,
          `the first work probe must see the command ${expected}`,
        );
      };
      await checkPid(provider, "alive");
      assert.equal(await stateOf(env, live), "running");
      if (paused) {
        await provider.suspend(h, signal());
        await env.opts.e2b?.assertPaused(h);
      }
      const first = await provider.kill(h, { tags: [...tags] }, signal());
      if (paused) {
        assertKill(first, [], [unseen], "paused kill");
        await env.opts.e2b?.assertPaused(h);
      } else {
        assertKill(first, [live], tags, "initial kill");
      }

      // Discard the first reply. A fresh provider must use persisted state before any replay.
      const fresh = checkedProvider(env);
      const restarted = { ...env, provider: fresh };
      if (paused) {
        await env.opts.e2b?.assertPaused(h);
        assert.equal(await fresh.resume(h, { rules: env.rules() }, signal()), "resumed");
      }
      assert.equal(
        await stateOf(restarted, live),
        "exited",
        "the live stop must settle before new work",
      );
      await checkPid(fresh, "gone");
      await assertCancelled(restarted, unseen);
      assertKill(await fresh.kill(h, { tags: [...tags] }, signal()), [], tags, "lost reply retry");
    },
  };
}

/** Invalid command tags must fail before the command has any effect, on both start paths. */
function invalidTagCase(kind: string, invalid: () => string): Case {
  return {
    name: `exec and startBackground refuse ${kind} tags`,
    async run(env) {
      const log = `${env.scratch}/tag-probe`;
      const command = `printf x >> '${log}'`;
      const setup = await env.exec(`mkdir -p '${env.scratch}'`);
      assert.equal(setup.exitCode, 0, "the tag probe directory must be writable");
      // A valid start with the same command and rules must run in each mode.
      for (const method of ["exec", "startBackground"] as const) {
        const start = (tag: string) =>
          env.provider[method](env.h, env.request(command, {}, tag), signal());
        const tag = newTag();
        await start(tag);
        await until(`the valid ${method} control to exit`, async () =>
          (await stateOf(env, tag)) === "exited" ? true : undefined,
        );
        const expected = method === "exec" ? "x" : "xx";
        assert.equal(
          await readText(env, log),
          expected,
          `the valid ${method} control must run once`,
        );
        const what = `${method} with a ${kind} tag`;
        await expectRejects(what, () => start(invalid()), isRefusal, "a tag refusal");
        assert.equal(await readText(env, log), expected, `${what} ran before refusal`);
      }
    },
  };
}

export const commandLifecycleCases: Case[] = [
  invalidTagCase("UUIDv4", randomUUID),
  invalidTagCase("malformed", () => "not-a-uuid"),
  invalidTagCase("far-future", () => deviceExecTag(Date.now() + 86_400_000, randomUUID())),
  {
    name: "a repeated startBackground of a tag starts nothing and returns the first startedAt",
    async run(env) {
      await env.exec(`mkdir -p '${env.scratch}'`);
      const log = `${env.scratch}/starts`;
      const tag = newTag();
      const first = await env.provider.startBackground(
        env.h,
        env.request(`echo first >> '${log}'; sleep 30`, {}, tag),
        signal(),
      );
      try {
        await until("the first start to run", async () =>
          (await readText(env, log)).includes("first") ? true : undefined,
        );
        const again = await env.provider.startBackground(
          env.h,
          env.request(`echo second >> '${log}'; sleep 30`, {}, tag),
          signal(),
        );
        assert.equal(
          again.startedAt,
          first.startedAt,
          "a repeated start answers the first startedAt",
        );
        // a second command would write at once: watch the log for a second
        const watchUntil = Date.now() + 1_000;
        for (;;) {
          const text = await readText(env, log);
          assert(!text.includes("second"), "a repeated start of a tag must start nothing");
          assert.equal(text.match(/first/g)?.length, 1, "the first command ran once");
          if (Date.now() > watchUntil) break;
          await waitTick();
        }
      } finally {
        await env.provider.kill(env.h, { tags: [tag] }, signal());
      }
    },
  },
  {
    name: "a tag that never ran answers unknown",
    // A fresh tag on a new instance is above any eviction watermark. too_old is not proof.
    async run(env) {
      const tag = newTag();
      assert.equal(await stateOf(env, tag), "unknown", "a tag that never ran answers unknown");
      const t = await env.provider.backgroundTail(
        env.h,
        { tag, fromByte: 0, maxBytes: 1024 },
        signal(),
      );
      assert.deepEqual(
        { stdout: t.stdout, stderr: t.stderr, nextByte: t.nextByte, truncated: t.truncated },
        { stdout: "", stderr: "", nextByte: 0, truncated: false },
        "the tail of a tag that never ran is empty",
      );
    },
  },
  {
    name: "background status distinguishes an ordinary exit 124 from a confirmed timeout",
    async run(env) {
      for (const timed of [false, true]) {
        const req = env.request(timed ? "exec sleep 60" : "exit 124");
        if (timed) req.timeoutMs = 1_000;
        const deadline = timed ? performance.now() + req.timeoutMs : undefined;
        await env.provider.startBackground(env.h, req, signal());
        const status = await until("the controlled background command to exit", async () => {
          const observed = await readExecStatus(env.provider, env.h, req.tag, deadline);
          return observed.state === "running" ? undefined : observed;
        });
        assert.equal(status.state, "exited", "the controlled command must have an exit record");
        if (timed) {
          assert.equal(status.timedOut, true, "the provider must confirm the controlled timeout");
          assert.equal(status.exitCode, null);
        } else {
          assert.equal(status.exitCode, 124, "preserve ordinary exit code 124");
        }
      }
    },
  },
  {
    name: "a tag that ran never answers unknown, also across suspend and resume",
    async run(env) {
      const foreground = newTag();
      const background = newTag();
      const r = await env.provider.exec(env.h, env.request("true", {}, foreground), signal());
      assert.equal(r.exitCode, 0, `the foreground command runs: ${output(parseExecResult(r))}`);
      await env.provider.startBackground(env.h, env.request("true", {}, background), signal());
      await until("the background command to end", async () =>
        (await stateOf(env, background)) === "exited" ? true : undefined,
      );
      const check = async (when: string) => {
        for (const [what, tag] of [
          ["the foreground tag", foreground],
          ["the background tag", background],
        ] as const)
          assert.equal(await stateOf(env, tag), "exited", `${what} answers exited ${when}`);
      };
      await check("once it ended");
      // A paused provider may lose supervision and report a null exit. The live
      // command's timeout cannot have fired during this short suspension.
      const live = env.request("exec sleep 60");
      live.timeoutMs = 60_000;
      await env.provider.startBackground(env.h, live, signal());
      assert.equal(await stateOf(env, live.tag), "running");
      await env.provider.suspend(env.h, signal());
      const paused = await stateOf(env, live.tag);
      assert(paused === "running" || paused === "exited", "a suspended live tag must be retained");
      await env.opts.e2b?.assertPaused(env.h);
      assert.equal(
        await env.provider.resume(env.h, { rules: env.rules() }, signal()),
        "resumed",
        "the suspended instance resumes",
      );
      await check("after suspend and resume");
      const resumed = await stateOf(env, live.tag);
      assert(resumed === "running" || resumed === "exited", "a resumed live tag must be retained");
      if (resumed === "running") await env.provider.kill(env.h, { tags: [live.tag] }, signal());
    },
  },
  durableKillCase(false),
  durableKillCase(true),
  {
    name: "kill never proves an unseen protocol-8 operation stopped",
    run: ({ provider, h }) => checkLegacyOperationKill(provider, h),
  },
  {
    name: "kill refuses more than 1000 tags",
    async run(env) {
      const tags = Array.from({ length: 1001 }, newTag);
      await expectRejects(
        "kill of 1001 tags",
        () => env.provider.kill(env.h, { tags }, signal()),
        isRefusal,
        "a batch refusal",
      );
    },
  },
  {
    name: "kill matches whole tags only",
    async run(env) {
      // Two valid tags differ only in their last hex digit. Prefix matching must not kill both.
      const now = Date.now();
      const seed = randomUUID();
      const first = deviceExecTag(now, seed);
      const other = deviceExecTag(now, seed.slice(0, -1) + (seed.endsWith("0") ? "1" : "0"));
      for (const tag of [first, other])
        await env.provider.startBackground(env.h, env.request("sleep 30", {}, tag), signal());
      try {
        await until("both commands to run", async () =>
          (await stateOf(env, first)) === "running" && (await stateOf(env, other)) === "running"
            ? true
            : undefined,
        );
        // A provider may reject a truncated identifier, or treat it as its own unseen tag.
        const prefix = first.slice(0, -1);
        const refused = Symbol("prefix refused");
        const partial = await Promise.resolve()
          .then(() => env.provider.kill(env.h, { tags: [prefix] }, signal()))
          .catch((e): typeof refused => {
            if (!isRefusal(e)) throw e;
            return refused;
          });
        if (partial !== refused) assertKill(partial, [], [prefix], "prefix kill");
        for (const tag of [first, other])
          assert.equal(await stateOf(env, tag), "running", "a prefix cannot stop a full tag");
        assertKill(
          await env.provider.kill(env.h, { tags: [first] }, signal()),
          [first],
          [first],
          "whole-tag kill",
        );
        await until("the killed command to end", async () =>
          (await stateOf(env, first)) === "exited" ? true : undefined,
        );
        assert.equal(await stateOf(env, other), "running", `${other} keeps running`);
      } finally {
        await env.provider.kill(env.h, { tags: [first, other] }, signal());
      }
    },
  },
  {
    name: "every work call on a gone instance throws gone",
    async run(env) {
      const live = newTag();
      if (env.opts.e2b) {
        await env.provider.startBackground(env.h, env.request("sleep 30", {}, live), signal());
        await until("the E2B command to run before destruction", async () =>
          (await stateOf(env, live)) === "running" ? true : undefined,
        );
      }
      await makeGone(env);
      if (env.opts.e2b) {
        // The VM and its file system are gone. Both the former live tag and the unseen
        // tag are durably stopped. No call here killed a running process.
        const tags = [live, newTag()];
        const check = async (provider: DeviceProvider, when: string) =>
          assertKill(await provider.kill(env.h, { tags: [...tags] }, signal()), [], tags, when);
        await check(env.provider, "destroyed E2B file system");
        await check(env.provider, "destroyed E2B file system retry");
        await check(checkedProvider(env), "destroyed E2B file system after restart");
      }
      const path = posix.join(rootsOf(env.h).workspace, "gone-probe");
      const rules = env.rules({ writeRoots: env.mode === "instance" ? "instance" : [path] });
      const gone = (what: string, call: () => Promise<unknown>) =>
        expectRejects(`${what} on a gone instance`, call, isSandboxGoneError, "SandboxGoneError");
      await gone("exec", () => env.provider.exec(env.h, env.request("true"), signal()));
      await gone("startBackground", () =>
        env.provider.startBackground(env.h, env.request("true"), signal()),
      );
      if (!env.opts.e2b)
        await gone("kill", () => env.provider.kill(env.h, { tags: [newTag()] }, signal()));
      await gone("readFile", () =>
        env.provider.readFile(env.h, { path, maxBytes: 16, rules }, signal()),
      );
      await gone("writeFile", () =>
        env.provider.writeFile(env.h, { path, bytes: new Uint8Array([1]), rules }, signal()),
      );
      await gone("stat", () => env.provider.stat(env.h, { path, rules }, signal()));
      assert.equal(
        await env.provider.resume(env.h, { rules: env.rules() }, signal()),
        "gone",
        "resume of a gone instance answers gone",
      );
    },
  },
  {
    name: "create on a missing file system throws FileSystemGoneError",
    async run(env) {
      const name = `cap-device-conformance-${randomUUID().slice(0, 8)}`;
      const fileSystem = await env.provider.createFileSystem({
        name,
        limits: LIMITS,
        signal: signal(),
      });
      await env.provider.destroyFileSystem(fileSystem, signal());
      let made: SandboxHandle | undefined;
      let error: unknown;
      try {
        made = await env.provider.create({
          name,
          limits: LIMITS,
          rules: env.rules(),
          fileSystem,
          signal: signal(),
          fence: { token: 1 },
        });
      } catch (e) {
        error = e;
      } finally {
        if (made !== undefined) await env.provider.destroy(made, signal(), null);
        await env.provider.destroyFileSystemByName(name, signal());
      }
      assert(
        isFileSystemGoneError(error),
        `create on a destroyed file system must throw FileSystemGoneError, got ${made !== undefined ? "a new instance" : String(error)}`,
      );
    },
  },
];
