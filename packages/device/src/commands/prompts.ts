import type { Command } from "../args.js";
import { ConsentStore } from "../consent/consent-store.js";
import { PromptsQueue, type QueuedPrompt } from "../consent/prompts-queue.js";
import {
  type ConsentLanguage,
  consentLanguage,
  dialogMessage,
  OUTSIDE_SANDBOX_QUESTION,
  OUTSIDE_SANDBOX_TEXT,
  SERVICE_ALLOW_QUESTION,
} from "../consent/texts.js";
import { confirmOnTerminal } from "./confirm.js";
import { keysHint } from "./outside-sandbox.js";

export interface PromptsDeps {
  /** The connection's directory: its consent and its queued prompts. */
  stateDir: string;
  out: (line: string) => void;
  err: (line: string) => void;
  /** The language the questions are shown in (default: the environment's). */
  lang?: ConsentLanguage;
  /** Asks one question on the terminal; absent when standard input is not a terminal. */
  ask?: (question: string) => Promise<string>;
}

/**
 * Why `prompt` cannot be allowed now: its switch is `never`, which only its own command turns
 * back on, explicitly. Undefined when it can.
 */
function blocked(store: ConsentStore, p: QueuedPrompt): string | undefined {
  const f = store.readFile();
  if (p.kind === "outside-sandbox")
    return f.outsideSandbox === "never"
      ? "Running outside the sandbox is set to never on this computer, so this question cannot allow it; turn it on explicitly with capybara-device outside-sandbox on."
      : undefined;
  return f.hostServices === "never"
    ? "Host services are set to never on this computer, so this question cannot allow one; turn them on explicitly with capybara-device services enable, then start the service again."
    : undefined;
}

/** Records exactly what a prompt named: its switch, and for a service its id and files digest. */
function apply(store: ConsentStore, p: QueuedPrompt): string {
  if (p.kind === "outside-sandbox") {
    store.set("outsideSandbox", "on");
    return "Approved calls may now run outside the sandbox on this computer.";
  }
  // the approval first: past the limit it writes nothing and the switch stays as it was
  store.allowService(p.service.id, p.service.digest, p.service.entry);
  if (p.kind === "host-services") store.set("hostServices", "on");
  return `Allowed ${p.service.id} with files ${p.service.digest}; its next start runs it.`;
}

/** Shows what allowing `p` grants, as `outside-sandbox on` and the dialog do, and the question. */
function describe(p: QueuedPrompt, lang: ConsentLanguage, out: (line: string) => void): string {
  out(dialogMessage(p, lang));
  if (p.kind === "outside-sandbox") {
    out(OUTSIDE_SANDBOX_TEXT[lang]);
    return OUTSIDE_SANDBOX_QUESTION[lang];
  }
  out(`  service ${p.service.id}`);
  out(`  files ${p.service.digest}`);
  return SERVICE_ALLOW_QUESTION[lang];
}

/**
 * `prompts list | allow <id> | deny <id>`: the questions queued for the machine's owner, by a
 * machine without a display session instead of showing a dialog, or after a dialog nobody
 * answered in time (device model spec §6.1); it needs no display, so it works over ssh. `allow`
 * shows what it grants and asks to confirm on the terminal (without one it needs `--yes`), then
 * records exactly what the prompt named; a switch set to never is not turned on by it. `deny`
 * drops it (Not now).
 */
export async function promptsCommand(
  cmd: Extract<Command, { command: "prompts" }>,
  deps: PromptsDeps,
): Promise<number> {
  const { out, err } = deps;
  const queue = new PromptsQueue(deps.stateDir);
  try {
    if (cmd.action === "list") {
      const prompts = queue.list();
      if (prompts.length === 0) {
        out("No questions are waiting on this machine.");
        return 0;
      }
      const lang = deps.lang ?? consentLanguage();
      for (const p of prompts) {
        out(`${p.id}  asked ${p.createdAt}`);
        // the program JSON-quoted, as in the dialog
        out(`  ${dialogMessage(p, lang)}`);
        if (p.kind !== "outside-sandbox") out(`  files ${p.service.digest}`);
      }
      out("Answer with: capybara-device prompts allow <id> | prompts deny <id>");
      const hint = keysHint(deps.stateDir, lang);
      if (hint !== undefined) out(hint);
      return 0;
    }
    const p = queue.find(cmd.id);
    if (!p) {
      err(`No question ${cmd.id} is waiting on this machine (see capybara-device prompts list).`);
      return 1;
    }
    if (cmd.action === "deny") {
      queue.take(cmd.id);
      out(`Denied ${cmd.id}; nothing changed. The next request asks again.`);
      return 0;
    }
    const store = new ConsentStore(deps.stateDir);
    const why = blocked(store, p);
    if (why !== undefined) {
      err(why);
      return 1;
    }
    // the person reads what it grants and confirms, like outside-sandbox on
    const lang = deps.lang ?? consentLanguage();
    const question = describe(p, lang, out);
    const hint = keysHint(deps.stateDir, lang);
    const confirmed = await confirmOnTerminal({
      yes: cmd.yes,
      ask: deps.ask,
      question,
      out,
      err,
      ...(hint !== undefined && { hint }),
    });
    if (!confirmed) return 1;
    // recorded before the prompt goes, so a failed write leaves the question to answer again
    const done = apply(store, p);
    queue.take(cmd.id);
    out(done);
    return 0;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}
