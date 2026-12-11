import { spawn as nodeSpawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { PromptsFullError, type PromptsQueue } from "./prompts-queue.js";
import {
  type ConsentLanguage,
  consentLanguage,
  DIALOG_BUTTONS,
  DIALOG_TITLE,
  type DialogButtons,
  type DialogQuestion,
  dialogMessage,
} from "./texts.js";

/** How long a dialog waits for the owner before it answers `timeout`. */
export const DIALOG_TIMEOUT_MS = 90_000;

export type DialogAnswer = "allow" | "not-now" | "never" | "timeout";

/**
 * A dialog's answer. A `timeout` names the prompt queued for the same question when there is one:
 * a headless machine queues every question, a shown dialog nobody answered in time queues it too.
 */
export interface DialogResult {
  answer: DialogAnswer;
  /** The id of the prompt queued for `capybara-device prompts allow|deny <id>`. */
  prompt?: string;
}

/**
 * A consent question shown to the machine's owner in their session (device model spec §6.1),
 * never in the web or a terminal: the program runs in the background under launchd or systemd.
 */
export interface Dialog {
  ask(q: DialogQuestion): Promise<DialogResult>;
}

/** The part of a child process a dialog uses. */
export interface DialogChild {
  stdout: NodeJS.ReadableStream | null;
  once(event: "exit", cb: (code: number | null) => void): unknown;
  once(event: "error", cb: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

/** Starts a dialog program with its arguments as argv (never through a shell). */
export type DialogSpawn = (command: string, args: string[]) => DialogChild;

const defaultSpawn: DialogSpawn = (command, args) =>
  nodeSpawn(command, args, { stdio: ["ignore", "pipe", "ignore"], shell: false });

type ChildOutcome =
  | { kind: "exit"; code: number | null; stdout: string }
  | { kind: "timeout" }
  | { kind: "error" };

/** Runs one dialog program, killed after `timeoutMs`. */
function runChild(
  spawn: DialogSpawn,
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<ChildOutcome> {
  return new Promise((resolve) => {
    let child: DialogChild;
    try {
      child = spawn(command, args);
    } catch {
      resolve({ kind: "error" });
      return;
    }
    let stdout = "";
    let done = false;
    const finish = (o: ChildOutcome) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(o);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ kind: "timeout" });
    }, timeoutMs);
    child.stdout?.on("data", (d: Buffer | string) => {
      if (stdout.length < 4096) stdout += d.toString();
    });
    child.once("error", () => finish({ kind: "error" }));
    child.once("exit", (code) => finish({ kind: "exit", code, stdout }));
  });
}

/** What {@link CommandDialog} runs, and how it reads the answer (`failed`: the dialog could not show). */
interface DialogProgram {
  command: string;
  args(message: string, buttons: DialogButtons, timeoutMs: number): string[];
  answer(code: number | null, stdout: string, buttons: DialogButtons): DialogAnswer | "failed";
}

/**
 * A dialog shown by a system program. Every value goes in as its own argv entry: never into a
 * script's text, never through a shell, never as markup. When the program cannot show the dialog
 * (missing, no session to show it in), the question goes to the prompts queue. When the dialog
 * was shown but nobody answered it in time, the answer is still `timeout`, and the question is
 * queued as well, so the owner can answer it with `capybara-device prompts` (over ssh, say); an
 * answer given in the dialog drops a queued copy of the same question.
 */
export class CommandDialog implements Dialog {
  private readonly headless: HeadlessDialog;

  constructor(
    private readonly program: DialogProgram,
    private readonly o: {
      lang: ConsentLanguage;
      queue: PromptsQueue;
      spawn?: DialogSpawn;
      timeoutMs?: number;
    },
  ) {
    this.headless = new HeadlessDialog(o.queue);
  }

  async ask(q: DialogQuestion): Promise<DialogResult> {
    const buttons = DIALOG_BUTTONS[this.o.lang];
    const timeoutMs = this.o.timeoutMs ?? DIALOG_TIMEOUT_MS;
    const args = this.program.args(dialogMessage(q, this.o.lang), buttons, timeoutMs);
    const outcome = await runChild(
      this.o.spawn ?? defaultSpawn,
      this.program.command,
      args,
      timeoutMs,
    );
    const answer =
      outcome.kind === "timeout"
        ? "timeout"
        : outcome.kind === "exit"
          ? this.program.answer(outcome.code, outcome.stdout.trim(), buttons)
          : "failed";
    if (answer === "failed") return this.headless.ask(q);
    if (answer === "timeout") return this.queueUnanswered(q);
    // answered in the dialog: a copy queued by an earlier unanswered dialog is answered too
    try {
      this.o.queue.drop(q);
    } catch {
      // a queue it cannot read keeps its copy; `prompts list` says why
    }
    return { answer };
  }

  /** Queues a question nobody answered in the dialog; `timeout` alone when it cannot be queued. */
  private queueUnanswered(q: DialogQuestion): DialogResult {
    try {
      return { answer: "timeout", prompt: this.o.queue.enqueue(q) };
    } catch {
      return { answer: "timeout" };
    }
  }
}

/** The answer osascript prints when the dialog gave up; no button label can be it. */
const GAVE_UP = "capybara:gave-up";

/**
 * The AppleScript of the macOS dialog. It holds no value: the message, title, buttons and timeout
 * come in as `argv`. The default button is Not now.
 */
export const OSASCRIPT_LINES: readonly string[] = [
  "on run argv",
  "set r to display dialog (item 1 of argv) with title (item 2 of argv) buttons {item 3 of argv, item 4 of argv, item 5 of argv} default button 2 giving up after ((item 6 of argv) as integer)",
  `if gave up of r then return "${GAVE_UP}"`,
  "return button returned of r",
  "end run",
];

export const osascriptProgram: DialogProgram = {
  command: "/usr/bin/osascript",
  args: (message, b, timeoutMs) => [
    ...OSASCRIPT_LINES.flatMap((line) => ["-e", line]),
    message,
    DIALOG_TITLE,
    b.never,
    b.notNow,
    b.allow,
    String(Math.max(1, Math.floor(timeoutMs / 1000))),
  ],
  answer: (code, out, b) => {
    if (code !== 0) return "failed";
    if (out === GAVE_UP) return "timeout";
    if (out === b.allow) return "allow";
    if (out === b.never) return "never";
    if (out === b.notNow) return "not-now";
    return "failed";
  },
};

export const zenityProgram: DialogProgram = {
  command: "zenity",
  args: (message, b, timeoutMs) => [
    "--question",
    "--no-markup",
    "--default-cancel",
    `--title=${DIALOG_TITLE}`,
    `--text=${message}`,
    `--ok-label=${b.allow}`,
    `--cancel-label=${b.notNow}`,
    `--extra-button=${b.never}`,
    `--timeout=${Math.max(1, Math.floor(timeoutMs / 1000))}`,
  ],
  // 0 OK, 1 Cancel or the extra button (its label on stdout), 5 the timeout
  answer: (code, out, b) => {
    if (code === 0) return "allow";
    if (code === 1) return out === b.never ? "never" : "not-now";
    if (code === 5) return "timeout";
    return "failed";
  },
};

/** The menu tags of the kdialog choices (never shown; the labels are). */
const KDIALOG_NOT_NOW = "not-now";
const KDIALOG_ALLOW = "allow";

/** Escapes text for Qt rich text: kdialog guesses markup, so the message is always rich text. */
const qtText = (s: string) =>
  `<qt>${s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")}</qt>`;

/**
 * kdialog offers two choices, Not now (first and the default) and Allow, as a menu. Its yes/no
 * boxes cannot be made safe: Enter selects Yes and Escape selects No, so Allow on either button
 * is one keystroke away. In the menu Enter takes the selected Not now and Escape (Cancel) answers
 * Not now; Don't ask again stays with the CLI (`services revoke --all`) and the other dialogs.
 */
export const kdialogProgram: DialogProgram = {
  command: "kdialog",
  args: (message, b) => [
    `--title=${DIALOG_TITLE}`,
    // the default names the item's tag, not its label
    `--default=${KDIALOG_NOT_NOW}`,
    "--menu",
    qtText(message),
    KDIALOG_NOT_NOW,
    b.notNow,
    KDIALOG_ALLOW,
    b.allow,
  ],
  // 0 with the chosen tag on stdout, 1 Cancel or Escape
  answer: (code, out) => {
    if (code === 1) return "not-now";
    if (code !== 0) return "failed";
    if (out === KDIALOG_ALLOW) return "allow";
    if (out === KDIALOG_NOT_NOW) return "not-now";
    return "failed";
  },
};

/**
 * A machine without a display session: the question is queued for `capybara-device prompts
 * allow|deny <id>` and answered `timeout` at once, naming the prompt; a full queue keeps the
 * questions waiting there and answers a plain `timeout`.
 */
export class HeadlessDialog implements Dialog {
  constructor(private readonly queue: PromptsQueue) {}

  async ask(q: DialogQuestion): Promise<DialogResult> {
    try {
      return { answer: "timeout", prompt: this.queue.enqueue(q) };
    } catch (error) {
      if (error instanceof PromptsFullError) return { answer: "timeout" };
      throw error;
    }
  }
}

/** Whether `name` is an executable on `PATH`. */
export function onPath(name: string, env: Record<string, string | undefined>): boolean {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir === "" || !isAbsolute(dir)) continue;
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch {
      // not here
    }
  }
  return false;
}

/**
 * The dialog of this machine: `osascript` on macOS; on Linux with a display session (`DISPLAY` or
 * `WAYLAND_DISPLAY`) `zenity`, else `kdialog`; otherwise (or when the program cannot show it)
 * the prompts queue ({@link HeadlessDialog}). A shown dialog nobody answers in time is queued too.
 */
export function pickDialog(o: {
  queue: PromptsQueue;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  lang?: ConsentLanguage;
  spawn?: DialogSpawn;
  which?: (name: string) => boolean;
  timeoutMs?: number;
}): Dialog {
  const platform = o.platform ?? process.platform;
  const env = o.env ?? process.env;
  const headless = new HeadlessDialog(o.queue);
  const opts = () => ({
    lang: o.lang ?? consentLanguage({ env, platform }),
    queue: o.queue,
    ...(o.spawn && { spawn: o.spawn }),
    ...(o.timeoutMs !== undefined && { timeoutMs: o.timeoutMs }),
  });
  if (platform === "darwin") return new CommandDialog(osascriptProgram, opts());
  if (platform !== "linux" || !(env.DISPLAY || env.WAYLAND_DISPLAY)) return headless;
  const which = o.which ?? ((name: string) => onPath(name, env));
  if (which("zenity")) return new CommandDialog(zenityProgram, opts());
  if (which("kdialog")) return new CommandDialog(kdialogProgram, opts());
  return headless;
}
