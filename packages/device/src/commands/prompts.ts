import type { Command } from "../args.js";
import { ConsentStore } from "../consent/consent-store.js";
import { PromptsQueue, type QueuedPrompt } from "../consent/prompts-queue.js";
import { type ConsentLanguage, consentLanguage, dialogMessage } from "../consent/texts.js";

export interface PromptsDeps {
  /** The connection's directory: its consent and its queued prompts. */
  stateDir: string;
  out: (line: string) => void;
  err: (line: string) => void;
  /** The language the questions are shown in (default: the environment's). */
  lang?: ConsentLanguage;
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

/**
 * `prompts list | allow <id> | deny <id>`: the questions a machine without a display session
 * queued for its owner instead of showing a dialog (device model spec §6.1). `allow` records
 * exactly what the prompt named; `deny` drops it (Not now).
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
        // the program JSON-quoted: whatever it holds reads as one quoted value
        const shown =
          p.kind === "outside-sandbox"
            ? p
            : { ...p, service: { ...p.service, program: JSON.stringify(p.service.program) } };
        out(`  ${dialogMessage(shown, lang)}`);
        if (p.kind !== "outside-sandbox") out(`  files ${p.service.digest}`);
      }
      out("Answer with: capybara-device prompts allow <id> | prompts deny <id>");
      return 0;
    }
    const p = queue.find(cmd.id);
    if (!p) {
      err(`No question ${cmd.id} is waiting on this machine (see capybara-device prompts list).`);
      return 1;
    }
    // recorded before the prompt goes, so a failed write leaves the question to answer again
    const done =
      cmd.action === "allow"
        ? apply(new ConsentStore(deps.stateDir), p)
        : `Denied ${cmd.id}; nothing changed. The next request asks again.`;
    queue.take(cmd.id);
    out(done);
    return 0;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}
