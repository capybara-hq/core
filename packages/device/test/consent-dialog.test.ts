import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CommandDialog,
  DIALOG_TIMEOUT_MS,
  type DialogChild,
  type DialogSpawn,
  HeadlessDialog,
  OSASCRIPT_LINES,
  pickDialog,
} from "../src/consent/dialog.js";
import { PromptsQueue } from "../src/consent/prompts-queue.js";
import { consentLanguage, type DialogQuestion, dialogMessage } from "../src/consent/texts.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
/** A plugin name a script would run if it were interpolated. */
const service = {
  id: "evil-plugin.svc",
  plugin: "evil-plugin",
  name: "svc",
  program: "/x/svc-files/evil-plugin.svc/main.js",
  entry: "main.js",
  digest: DIGEST,
};
const hostQ: DialogQuestion = { kind: "host-services", service };

/** A fake spawn: records each launch and answers with `exit` (or never, when undefined). */
function fakeSpawn(answer?: { code: number | null; stdout?: string }) {
  const calls: { command: string; args: string[]; killed: boolean }[] = [];
  const spawn: DialogSpawn = (command, args) => {
    const call = { command, args, killed: false };
    calls.push(call);
    const child = new EventEmitter() as EventEmitter & DialogChild;
    const stdout = new PassThrough();
    Object.assign(child, {
      stdout,
      kill: () => {
        call.killed = true;
        return true;
      },
    });
    if (answer)
      setImmediate(() => {
        if (answer.stdout !== undefined) stdout.write(answer.stdout);
        setImmediate(() => child.emit("exit", answer.code));
      });
    return child;
  };
  return { spawn, calls };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cap-dialog-"));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe("pickDialog", () => {
  it("osascript gets values via argv", async () => {
    const { spawn, calls } = fakeSpawn({ code: 0, stdout: "Allow\n" });
    const dialog = pickDialog({
      queue: new PromptsQueue(dir),
      platform: "darwin",
      lang: "en",
      spawn,
    });
    expect(await dialog.ask(hostQ)).toEqual({ answer: "allow" });
    const [call] = calls;
    expect(call?.command).toBe("/usr/bin/osascript");
    const script = (call?.args ?? []).filter((_, i, a) => a[i - 1] === "-e");
    expect(script).toEqual([...OSASCRIPT_LINES]);
    // the script holds no value: the plugin name and the program are argv entries of their own
    expect(script.join("\n")).not.toContain("evil-plugin");
    const argv = (call?.args ?? []).slice(OSASCRIPT_LINES.length * 2);
    expect(argv).toEqual([
      dialogMessage(hostQ, "en"),
      "Capybara",
      "Don't ask again",
      "Not now",
      "Allow",
      "90",
    ]);
  });

  it("maps the osascript buttons, and a failed osascript falls back to the queue", async () => {
    const queue = new PromptsQueue(dir);
    for (const [stdout, answer] of [
      ["不再询问\n", "never"],
      ["暂不\n", "not-now"],
    ] as const) {
      const { spawn } = fakeSpawn({ code: 0, stdout });
      expect(await pickDialog({ queue, platform: "darwin", lang: "zh", spawn }).ask(hostQ)).toEqual(
        { answer },
      );
    }
    // an answered dialog queues nothing
    expect(queue.list()).toEqual([]);
    // no GUI session to show it in: queued for capybara-device prompts
    const { spawn } = fakeSpawn({ code: 1 });
    const res = await pickDialog({ queue, platform: "darwin", lang: "en", spawn }).ask(hostQ);
    expect(res).toEqual({ answer: "timeout", prompt: expect.stringMatching(/^[0-9a-f]{8}$/) });
    expect(queue.list()).toMatchObject([{ id: res.prompt, kind: "host-services", service }]);
  });

  it("zenity picked with DISPLAY", async () => {
    const { spawn, calls } = fakeSpawn({ code: 1, stdout: "Don't ask again\n" });
    const which = (name: string) => name === "zenity" || name === "kdialog";
    const dialog = pickDialog({
      queue: new PromptsQueue(dir),
      platform: "linux",
      env: { DISPLAY: ":0" },
      lang: "en",
      spawn,
      which,
    });
    expect(await dialog.ask(hostQ)).toEqual({ answer: "never" });
    expect(calls[0]?.command).toBe("zenity");
    // plain text, never Pango markup; each value one argv entry
    expect(calls[0]?.args).toContain("--no-markup");
    expect(calls[0]?.args).toContain(`--text=${dialogMessage(hostQ, "en")}`);
    // kdialog when zenity is missing, also under Wayland; its message escaped as rich text
    // kdialog: a menu of Not now (the default) and Allow, the chosen tag on stdout
    const k = fakeSpawn({ code: 0, stdout: "allow\n" });
    const kd = pickDialog({
      queue: new PromptsQueue(dir),
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      lang: "en",
      spawn: k.spawn,
      which: (name) => name === "kdialog",
    });
    expect(
      await kd.ask({ kind: "service", service: { ...service, name: "<b>x</b>" }, updated: false }),
    ).toEqual({ answer: "allow" });
    expect(k.calls[0]?.command).toBe("kdialog");
    expect(k.calls[0]?.args.slice(0, 3)).toEqual([
      "--title=Capybara",
      "--default=not-now",
      "--menu",
    ]);
    expect(k.calls[0]?.args.slice(-4)).toEqual(["not-now", "Not now", "allow", "Allow"]);
    expect(k.calls[0]?.args[3]).toContain("&lt;b&gt;x&lt;/b&gt;");
    // no display session: the queue
    expect(
      pickDialog({ queue: new PromptsQueue(dir), platform: "linux", env: {}, which, spawn }),
    ).toBeInstanceOf(HeadlessDialog);
  });

  it("kdialog: Enter (the default Not now) and Escape never allow, nor set never", async () => {
    for (const [code, stdout, answer] of [
      [0, "not-now\n", "not-now"],
      [1, "", "not-now"],
      [0, "allow\n", "allow"],
    ] as const) {
      const { spawn } = fakeSpawn({ code, stdout });
      const dialog = pickDialog({
        queue: new PromptsQueue(dir),
        platform: "linux",
        env: { DISPLAY: ":0" },
        lang: "en",
        spawn,
        which: (name) => name === "kdialog",
      });
      expect(await dialog.ask(hostQ)).toEqual({ answer });
    }
  });

  it("headless enqueues a prompt and answers timeout", async () => {
    const queue = new PromptsQueue(dir);
    const dialog = new HeadlessDialog(queue);
    const first = await dialog.ask(hostQ);
    expect(first).toEqual({ answer: "timeout", prompt: expect.stringMatching(/^[0-9a-f]{8}$/) });
    // the same question keeps its prompt; another one gets its own
    expect(await dialog.ask(hostQ)).toEqual(first);
    const other = await dialog.ask({ kind: "outside-sandbox" });
    expect(other.prompt).not.toBe(first.prompt);
    expect(queue.list().map((p) => p.id)).toEqual([first.prompt, other.prompt]);
  });

  it("times out after 90 s and queues the unanswered question", async () => {
    vi.useFakeTimers();
    const { spawn, calls } = fakeSpawn();
    const queue = new PromptsQueue(dir);
    const dialog = new CommandDialog(
      {
        command: "zenity",
        args: () => [],
        answer: () => "allow",
      },
      { lang: "en", queue, spawn },
    );
    let settled: unknown;
    const p = dialog.ask(hostQ).then((r) => {
      settled = r;
    });
    await vi.advanceTimersByTimeAsync(DIALOG_TIMEOUT_MS - 1);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await p;
    const prompt = queue.list()[0]?.id;
    expect(settled).toEqual({ answer: "timeout", prompt });
    expect(prompt).toMatch(/^[0-9a-f]{8}$/);
    expect(calls[0]?.killed).toBe(true);
  });

  describe("a shown dialog nobody answered goes to the prompts queue", () => {
    it("osascript gave up: timeout naming the queued prompt, the same question keeps its id", async () => {
      const queue = new PromptsQueue(dir);
      const gaveUp = () => {
        const { spawn } = fakeSpawn({ code: 0, stdout: "capybara:gave-up\n" });
        return pickDialog({ queue, platform: "darwin", lang: "en", spawn });
      };
      const first = await gaveUp().ask(hostQ);
      expect(first).toEqual({ answer: "timeout", prompt: expect.stringMatching(/^[0-9a-f]{8}$/) });
      expect(await gaveUp().ask(hostQ)).toEqual(first);
      const outside = await gaveUp().ask({ kind: "outside-sandbox" });
      expect(outside.answer).toBe("timeout");
      expect(queue.list()).toMatchObject([
        { id: first.prompt, kind: "host-services", service },
        { id: outside.prompt, kind: "outside-sandbox" },
      ]);
    });

    it("zenity's own timeout (exit 5) is queued too", async () => {
      const queue = new PromptsQueue(dir);
      const { spawn } = fakeSpawn({ code: 5 });
      const dialog = pickDialog({
        queue,
        platform: "linux",
        env: { DISPLAY: ":0" },
        lang: "en",
        spawn,
        which: (name) => name === "zenity",
      });
      const res = await dialog.ask({ kind: "outside-sandbox" });
      expect(res).toEqual({ answer: "timeout", prompt: queue.list()[0]?.id });
    });

    it("an answer in a later dialog drops the queued copy of the question", async () => {
      const queue = new PromptsQueue(dir);
      const ask = (stdout: string, q: DialogQuestion) =>
        pickDialog({
          queue,
          platform: "darwin",
          lang: "en",
          spawn: fakeSpawn({ code: 0, stdout }).spawn,
        }).ask(q);
      await ask("capybara:gave-up\n", hostQ);
      const outside = await ask("capybara:gave-up\n", { kind: "outside-sandbox" });
      expect(queue.list()).toHaveLength(2);
      expect(await ask("Not now\n", hostQ)).toEqual({ answer: "not-now" });
      expect(queue.list()).toMatchObject([{ id: outside.prompt, kind: "outside-sandbox" }]);
      expect(await ask("Allow\n", { kind: "outside-sandbox" })).toEqual({ answer: "allow" });
      expect(queue.list()).toEqual([]);
    });

    it("a question it cannot queue still answers timeout", async () => {
      const queue = new PromptsQueue(dir);
      // a prompts file other users can write is refused
      writeFileSync(join(dir, "prompts.json"), '{"version":1,"prompts":[]}', { mode: 0o666 });
      chmodSync(join(dir, "prompts.json"), 0o666);
      const { spawn } = fakeSpawn({ code: 0, stdout: "capybara:gave-up\n" });
      expect(await pickDialog({ queue, platform: "darwin", lang: "en", spawn }).ask(hostQ)).toEqual(
        { answer: "timeout" },
      );
    });
  });
});

describe("texts", () => {
  it("picks zh from LC_ALL or LANG, and macOS's language without either", () => {
    expect(consentLanguage({ env: { LANG: "zh_CN.UTF-8" }, platform: "linux" })).toBe("zh");
    expect(consentLanguage({ env: { LC_ALL: "en_US.UTF-8", LANG: "zh_CN.UTF-8" } })).toBe("en");
    expect(consentLanguage({ env: {}, platform: "linux" })).toBe("en");
    expect(
      consentLanguage({ env: {}, platform: "darwin", appleLanguage: () => "zh-Hans-CN" }),
    ).toBe("zh");
  });

  it("uses the exact copy", () => {
    expect(dialogMessage({ kind: "outside-sandbox" }, "en")).toBe(
      "Allow Capybara to run commands you approve in conversations outside the sandbox on this computer?",
    );
    expect(dialogMessage({ kind: "outside-sandbox" }, "zh")).toBe(
      "允许 Capybara 在这台电脑的沙箱外运行你在会话中批准的命令？",
    );
    const s = { ...service, plugin: "agents", name: "claude", program: "/p/main.js" };
    expect(dialogMessage({ kind: "host-services", service: s }, "en")).toBe(
      'Allow trusted platform plugins to run programs on this computer as you? agents wants to start claude ("/p/main.js").',
    );
    expect(dialogMessage({ kind: "host-services", service: s }, "zh")).toBe(
      '允许平台信任的插件以你的身份在这台电脑上运行程序？agents 想启动 claude（"/p/main.js"）。',
    );
    expect(dialogMessage({ kind: "service", service: s, updated: false }, "en")).toBe(
      'agents wants to start claude on this computer as you: "/p/main.js"',
    );
    expect(dialogMessage({ kind: "service", service: s, updated: true }, "zh")).toBe(
      'agents 已更新，想启动新版的 claude："/p/main.js"',
    );
  });
});
