import { Fragment, type ReactNode } from "react";
import { type PersonLike, PersonName } from "../../display/person-name";
import { useMobileSizes } from "../../shell/touch";
import { fillCopy } from "../tool-copy";

/** How much of a network ask's command the card shows. */
export const NETWORK_COMMAND_MAX = 300;

/** Paths longer than this are middle-truncated in the working-root line. */
export const WORKING_ROOT_MAX = 64;

/** A `who`: plain text stays text, a person is a 16 PersonName (spec §6.16.11, §6.16.12). */
export function whoNode(who: string | PersonLike): ReactNode {
  return typeof who === "string" ? (
    who
  ) : (
    <PersonName name={who.name} avatarUrl={who.avatarUrl} initialFrom={who.initialFrom} size={16} />
  );
}

/** Fills `{who}` with a node and the other placeholders with text. */
export function fillWho(
  tpl: string,
  who: string | PersonLike,
  vars: Record<string, string>,
): ReactNode {
  const parts = tpl.split(/(\{\w+\})/);
  return parts.map((part, i) => {
    const m = part.match(/^\{(\w+)\}$/);
    // biome-ignore lint/suspicious/noArrayIndexKey: the template's parts keep their order
    if (!m) return <Fragment key={i}>{part}</Fragment>;
    const k = m[1] as string;
    // biome-ignore lint/suspicious/noArrayIndexKey: the template's parts keep their order
    if (k === "who") return <Fragment key={i}>{whoNode(who)}</Fragment>;
    // biome-ignore lint/suspicious/noArrayIndexKey: the template's parts keep their order
    return <Fragment key={i}>{vars[k] ?? part}</Fragment>;
  });
}

/** Text parts and a person's node joined by " · ", the empty ones left out. */
export function joinDots(items: (string | ReactNode | undefined | "")[]): ReactNode {
  const shown = items.filter((x) => x !== undefined && x !== "" && x !== null && x !== false);
  return shown.map((x, i) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: the parts keep their order
    <Fragment key={i}>
      {i > 0 ? " · " : null}
      {x}
    </Fragment>
  ));
}

/** Keeps the start and the end of a long path: "/Users/grant/Proj…/packages/importer". */
export function middleClip(text: string, max: number = WORKING_ROOT_MAX): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  const keep = Math.max(2, max - 1);
  const head = Math.floor(keep * 0.4);
  const tail = keep - head;
  return `${chars.slice(0, head).join("")}…${chars.slice(chars.length - tail).join("")}`;
}

/**
 * A fixed copy string with `{name}` placeholders filled with plain text and backtick pairs drawn
 * as inline code. The template is split first, so a value is never read as markup.
 */
export function richCopy(tpl: string, vars: Record<string, string | number> = {}): ReactNode[] {
  return tpl.split(/`([^`\n]+)`/).map((part, i) => {
    const text = fillCopy(part, vars);
    return i % 2 === 1 ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed string
      <code key={i} className="cb-md-code" data-part="inline-code">
        {text}
      </code>
    ) : (
      text
    );
  });
}

/** The plain text of {@link richCopy} (an accessible name). */
export function plainCopy(tpl: string, vars: Record<string, string | number> = {}): string {
  return fillCopy(tpl.replace(/`/g, ""), vars);
}

/** A command clipped for the card. */
export function clipCommand(command: string, max = NETWORK_COMMAND_MAX): string {
  const chars = Array.from(command);
  return chars.length <= max ? command : `${chars.slice(0, max - 1).join("")}…`;
}

export function stackActions(count: number): "true" | undefined {
  return count > 2 ? "true" : undefined;
}

/**
 * Orders a pending approval's buttons for the form factor: the approvals then the deny button, and
 * on touch (spec §6.16.11) the short deny button first, the wider grants next and the primary approval
 * (the first scope) last, at the thumb's end of the row.
 */
export function useActionOrder(): (
  approve: ReactNode[],
  deny: ReactNode,
  touchDeny: ReactNode,
) => ReactNode[] {
  // Action order follows the pointer, independently of window width (design spec §2.5).
  const touch = useMobileSizes() === true;
  return (approve: ReactNode[], deny: ReactNode, touchDeny: ReactNode): ReactNode[] =>
    touch ? [touchDeny, ...approve.slice(1), ...approve.slice(0, 1)] : [...approve, deny];
}
