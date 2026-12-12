/**
 * The confirmation of a consent the person gives on the machine's terminal (`outside-sandbox on`,
 * `prompts allow`): the question with `[y/N]` (default No) when standard input is a terminal;
 * without one only `--yes` confirms. True when confirmed; otherwise it says why nothing changed.
 */
export async function confirmOnTerminal(o: {
  /** `--yes`: confirmed ahead (a script, or no terminal). */
  yes: boolean | undefined;
  /** Asks one question on the terminal; absent when standard input is not a terminal. */
  ask: ((question: string) => Promise<string>) | undefined;
  /** The question, ending with `[y/N]`. */
  question: string;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Said when nothing changed for want of a terminal: on a machine with pinned keys, that the
   * person can also allow it from Capybara with their key. */
  hint?: string;
}): Promise<boolean> {
  if (o.yes === true) return true;
  if (o.ask === undefined) {
    o.err("Not changed: confirm on a terminal, or pass --yes to confirm without a question.");
    if (o.hint !== undefined) o.err(o.hint);
    return false;
  }
  const answer = (await o.ask(`${o.question} `)).trim().toLowerCase();
  if (answer === "y" || answer === "yes") return true;
  o.out("Not changed.");
  return false;
}
