import type { JSX, ReactNode } from "react";
import { Button } from "../../controls/button";
import { Input } from "../../controls/inputs";
import { formatBytes } from "../../display/attachments";
import { useHaptics } from "../../native";
import { useDesignT } from "../../provider";
import { fillCopy } from "../tool-copy";
import type { ApprovalFact, ApprovalFile, ApprovalScope } from "./approval-types";
import { middleClip } from "./shared";

/** The requester's reason: a small attribution over the words in the prose font. */
export function ApprovalReason({
  reason,
}: {
  reason: { text: string; label?: string };
}): JSX.Element {
  const t = useDesignT();
  return (
    <figure className="cb-hcard-reason" data-part="reason">
      <figcaption className="cb-muted cb-small" data-part="reason-label">
        {reason.label ?? t("hitl.reasonLabel")}
      </figcaption>
      <blockquote className="cb-hcard-reason-text" data-part="reason-text">
        {reason.text}
      </blockquote>
    </figure>
  );
}

/** The facts list: label and values as a compact grid, every value on its own line. */
export function ApprovalFacts({ facts }: { facts: ApprovalFact[] }): JSX.Element | null {
  const shown = facts.filter((f) => f.values.length > 0);
  if (shown.length === 0) return null;
  return (
    <dl className="cb-hcard-facts" data-part="facts">
      {shown.map((f, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the facts are fixed per render
        <div key={i} className="cb-hcard-fact" data-part="fact">
          <dt className="cb-hcard-fact-label" data-part="fact-label">
            {f.label}
          </dt>
          {f.values.map((v, j) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: an exact list may repeat a value
            <dd key={j} className="cb-hcard-fact-value" data-part="fact-value">
              {v}
            </dd>
          ))}
        </div>
      ))}
    </dl>
  );
}

/** "Runs in <path>": the path mono and middle-truncated, the full path as its title. */
export function WorkingRoot({ path }: { path: string }): JSX.Element {
  const t = useDesignT();
  const [before, after = ""] = t("hitl.workingRoot").split("{path}");
  return (
    <div className="cb-muted cb-small cb-hcard-root" data-part="working-root">
      {before}
      <code className="cb-hcard-root-path" data-part="working-root-path" title={path}>
        {middleClip(path)}
      </code>
      {after}
    </div>
  );
}

/**
 * The scope hints of a tool or command approval: small lines under the whole action row, so the
 * buttons stay adjacent. With more than one hinted scope each line names its button.
 */
export function ScopeHintLines({
  scopes,
  hints,
  label,
}: {
  scopes: ApprovalScope[];
  hints: Partial<Record<ApprovalScope, string>> | undefined;
  label(scope: ApprovalScope): string;
}): JSX.Element | null {
  const shown = scopes.filter((scope) => (hints?.[scope] ?? "") !== "");
  if (shown.length === 0) return null;
  return (
    <>
      {shown.map((scope) => (
        <div key={scope} className="cb-muted cb-small" data-part="scope-hint">
          {shown.length > 1 ? `${label(scope)} · ${hints?.[scope]}` : hints?.[scope]}
        </div>
      ))}
    </>
  );
}

/** The notes under the actions. */
export function ApprovalNotes({ notes }: { notes: string[] | undefined }): JSX.Element | null {
  if (notes === undefined || notes.length === 0) return null;
  return (
    <>
      {notes.map((n, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the notes are fixed per render
        <div key={i} className="cb-muted cb-small" data-part="card-hint">
          {n}
        </div>
      ))}
    </>
  );
}

function valueText(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

/**
 * Every input property as key / value text: the key arguments first (in their order, those present),
 * then the rest in input order; strings as they are, anything else as compact JSON.
 */
export function approvalArgs(
  input: Record<string, unknown>,
  keyArgs: readonly string[] = [],
): [string, string][] {
  const first = keyArgs.filter((k, i) => Object.hasOwn(input, k) && keyArgs.indexOf(k) === i);
  const rest = Object.keys(input).filter((k) => !first.includes(k));
  return [...first, ...rest].map((k) => [k, valueText(input[k])]);
}

export function fullInput(input: Record<string, unknown>): string {
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

/** Only a WebP data URL is shown as the thumbnail (the kernel makes nothing else). */
const THUMBNAIL_URL = /^data:image\/webp;base64,[A-Za-z0-9+/=]+$/;

/**
 * The file an approval takes: its thumbnail (an image), name, size and the sha256's first 12 hex.
 * The approval block draws it; the inbox's approval detail shows the same row.
 */
export function ApprovalFileRow({ file }: { file: ApprovalFile }): JSX.Element {
  const t = useDesignT();
  const thumb = file.thumbnail !== undefined && THUMBNAIL_URL.test(file.thumbnail);
  return (
    <div className="cb-hcard-file" data-part="file">
      {thumb ? (
        <img
          className="cb-hcard-file-thumb"
          data-part="file-thumbnail"
          src={file.thumbnail}
          alt=""
        />
      ) : null}
      <span className="cb-hcard-file-text">
        <span className="cb-hcard-file-name" data-part="file-name" title={file.name}>
          {file.name}
        </span>
        <span className="cb-muted cb-small" data-part="file-meta">
          {fillCopy(t("hitl.fileMeta"), {
            size: formatBytes(file.size),
            sha: file.sha256.slice(0, 12),
          })}
        </span>
      </span>
    </div>
  );
}

/**
 * One approve button (every approval card's); with a hint, the hint is a small line under it. A
 * grant plays the `success` haptic.
 */
export function ScopeChoice({
  primary,
  disabled,
  label,
  hint,
  onClick,
}: {
  primary: boolean;
  disabled: boolean;
  label: string;
  hint: ReactNode | undefined;
  onClick(): void;
}): JSX.Element {
  const haptics = useHaptics();
  const button = (
    <Button
      data-approval-grant=""
      variant={primary ? "primary" : "default"}
      disabled={disabled}
      onClick={() => {
        haptics("success");
        onClick();
      }}
    >
      {label}
    </Button>
  );
  if (hint === undefined || hint === null || hint === "") return button;
  return (
    <span className="cb-hcard-choice" data-part="scope-choice">
      {button}
      <span className="cb-muted cb-small" data-part="scope-hint">
        {hint}
      </span>
    </span>
  );
}

/** Shared deny reason input and confirmation actions for approval cards. */
export function ApprovalDenyForm({
  inputId,
  reason,
  busy,
  onReasonChange,
  onDeny,
  onCancel,
}: {
  inputId: string;
  reason: string;
  busy: boolean;
  onReasonChange(value: string): void;
  onDeny?: ((reason?: string) => void) | undefined;
  onCancel(): void;
}): JSX.Element {
  const t = useDesignT();
  const trimmed = reason.trim();
  const submit = () => onDeny?.(trimmed === "" ? undefined : trimmed);
  return (
    <div className="cb-hcard-deny">
      <Input
        id={inputId}
        aria-label={t("hitl.denyReason")}
        placeholder={t("hitl.denyPlaceholder")}
        value={reason}
        disabled={busy}
        onChange={(e) => onReasonChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
      />
      <div className="cb-hcard-actions">
        <Button variant="danger" disabled={busy} onClick={submit}>
          {t("hitl.deny")}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={onCancel}>
          {t("hitl.cancel")}
        </Button>
        <span className="cb-hcard-note" data-part="card-note">
          {t("hitl.denyNote")}
        </span>
      </div>
    </div>
  );
}
