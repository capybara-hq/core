import type { Command } from "../args.js";
import { ConsentStore } from "../consent/consent-store.js";

import {
  type ConsentLanguage,
  consentLanguage,
  OUTSIDE_SANDBOX_QUESTION,
  OUTSIDE_SANDBOX_TEXT,
} from "../consent/texts.js";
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

export async function outsideSandboxCommand(
  cmd: Extract<Command, { command: "outside-sandbox" }>,
  deps: OutsideSandboxDeps,
): Promise<number> {
  const { out, err } = deps;
  const store = new ConsentStore(deps.stateDir);
  try {
    if (cmd.action === "status") {
      out(`Outside the sandbox: ${store.readFile().outsideSandbox ? "on" : "off"}`);
      return 0;
    }
    if (cmd.action === "on") {
      const lang = deps.lang ?? consentLanguage();
      out(OUTSIDE_SANDBOX_TEXT[lang]);
      const confirmed = await confirmOnTerminal({
        yes: cmd.yes,
        ask: deps.ask,
        question: OUTSIDE_SANDBOX_QUESTION[lang],
        out,
        err,
      });
      if (!confirmed) return 1;
    }
    store.set("outsideSandbox", cmd.action === "on");
    out(`Outside the sandbox: ${cmd.action}`);
    return 0;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}
