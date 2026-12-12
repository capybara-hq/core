import type { Command } from "../args.js";
import { ConsentStore } from "../consent/consent-store.js";
import { PromptsQueue } from "../consent/prompts-queue.js";
import {
  type ConsentLanguage,
  consentLanguage,
  KEY_ALLOW_HINT,
  OUTSIDE_SANDBOX_QUESTION,
  OUTSIDE_SANDBOX_TEXT,
} from "../consent/texts.js";
import { KeyStore } from "../keys/key-store.js";
import { confirmOnTerminal } from "./confirm.js";

export interface OutsideSandboxDeps {
  /** The connection's directory: consent is per device registration. */
  stateDir: string;
  out: (line: string) => void;
  err: (line: string) => void;
  /** The language of the text and the question (default: the environment's). */
  lang?: ConsentLanguage;
  /** Asks one question on the terminal; absent when standard input is not a terminal. */
  ask?: (question: string) => Promise<string>;
}

const STATE_LINE: Record<string, string> = {
  on: "Outside the sandbox: on (commands approved in conversations run outside the sandbox without a dialog)",
  off: "Outside the sandbox: off (the first approved command asks in a dialog on this computer)",
  never:
    "Outside the sandbox: never (approved commands are refused without asking; turn on with capybara-device outside-sandbox on)",
};

/**
 * `outside-sandbox status | on [--yes] | off | never`: the owner's answer, ahead of time, to the
 * outside-sandbox question for one connection (device model spec §6.1), the same answer the dialog
 * and `prompts allow` record. `on` prints what it lets through and what stays open, then asks to
 * confirm on the terminal (default No); without a terminal it needs `--yes`. `off` asks in a
 * dialog again, `never` refuses without asking. `on` and `never` answer a queued outside-sandbox
 * prompt too. The running program reads the consent fresh on every call.
 */
export async function outsideSandboxCommand(
  cmd: Extract<Command, { command: "outside-sandbox" }>,
  deps: OutsideSandboxDeps,
): Promise<number> {
  const { out, err } = deps;
  const store = new ConsentStore(deps.stateDir);
  try {
    const lang = deps.lang ?? consentLanguage();
    const hint = keysHint(deps.stateDir, lang);
    if (cmd.action === "status") {
      const state = store.readFile().outsideSandbox;
      out(STATE_LINE[state] as string);
      if (state === "off" && hint !== undefined) out(hint);
      return 0;
    }
    if (cmd.action === "on") {
      out(OUTSIDE_SANDBOX_TEXT[lang]);
      const confirmed = await confirmOnTerminal({
        yes: cmd.yes,
        ask: deps.ask,
        question: OUTSIDE_SANDBOX_QUESTION[lang],
        out,
        err,
        ...(hint !== undefined && { hint }),
      });
      if (!confirmed) return 1;
      store.set("outsideSandbox", "on");
      dropQueued(deps.stateDir);
      out(
        "Approved calls may now run outside the sandbox on this computer. `capybara-device outside-sandbox off` takes it back.",
      );
      return 0;
    }
    store.set("outsideSandbox", cmd.action);
    if (cmd.action === "never") {
      dropQueued(deps.stateDir);
      out(
        "Approved calls are refused outside the sandbox on this computer without asking; `capybara-device outside-sandbox on` allows them.",
      );
    } else out("The first approved call to run outside the sandbox asks in a dialog again.");
    return 0;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}

/** {@link KEY_ALLOW_HINT} on a machine with pinned keys for this connection. */
export function keysHint(stateDir: string, lang: ConsentLanguage): string | undefined {
  return new KeyStore(stateDir).keys().length > 0 ? KEY_ALLOW_HINT[lang] : undefined;
}

/** Drops a queued outside-sandbox prompt, now answered (best effort: the switch is what counts). */
function dropQueued(stateDir: string): void {
  try {
    new PromptsQueue(stateDir).drop({ kind: "outside-sandbox" });
  } catch {
    // a prompts file it cannot read keeps its copy; `prompts list` says why
  }
}
