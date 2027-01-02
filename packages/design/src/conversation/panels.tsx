import {
  type CSSProperties,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useId,
  useRef,
  useState,
} from "react";
import { Button, IconButton } from "../controls/button";
import { Badge } from "../display/basic";
import { EmptyState } from "../display/empty-state";
import { useSkeletonAnnounces } from "../display/skeleton";
import { Tooltip } from "../display/tooltip";
import { UsageMeter } from "../display/usage-meter";
import { Icon } from "../icons/icon";
import type { IconName } from "../icons/paths";
import { BoxScope, useInBox } from "../layout/box";
import { useRendersNothing } from "../layout/renders-nothing";
import { useDesignLink, useDesignT } from "../provider";
import { DragFill } from "../shell/drag-fill";
import { useRegisterShellPage } from "../shell/shell-page";
import { LoadFailed } from "./file-preview";
import { TypeBadge } from "./files";
import { ConvMenu, type ConvMenuEntry } from "./menu";
import { useRightFull, useRightPushed } from "./right-full";
import { fillCopy } from "./tool-copy";

// The extension slots and side areas of the conversation page (spec §6.16.16–§6.16.18): the
// inline card, the properties panel and its sections, and the right panel. An extension block that
// fails shows the load-failure line in that block only.

export type BlockState = "ready" | "loading" | "failed";

/**
 * Skeleton bars (`selected`, radius `sm`, `aria-busy`): loading never spins in a block. Inside a
 * skeleton group (a loading page) the group announces, so the bars are only decorative.
 * `inset`: the bars take a padded body's inset (`space.4`) themselves, for a loading shape drawn
 * in a pane without padding (a flush right panel body, a file preview body), so they never touch
 * the pane's edges.
 */
export function SkeletonBars({
  widths = [56, 72, 48, 64],
  inset = false,
}: {
  widths?: number[];
  inset?: boolean;
}): JSX.Element {
  const t = useDesignT();
  const announces = useSkeletonAnnounces();
  return (
    <div
      className="cb-skeleton-list"
      data-part="skeleton-list"
      data-inset={inset ? "pane" : undefined}
      {...(announces
        ? { role: "status", "aria-busy": "true", "aria-label": t("card.loading") }
        : { "aria-hidden": "true" })}
    >
      {widths.map((w, i) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: the bars are positional
          key={i}
          className="cb-skeleton-bar"
          data-part="skeleton-bar"
          style={{ "--cb-skeleton-w": `${w}%` } as CSSProperties}
        />
      ))}
    </div>
  );
}

// ── Inline card (§6.16.16) ──────────────────────────────────────────────────

export type InlineCardProps = {
  /** The extension's name: "来自 <source> 的卡片". */
  source: string;
  /** Overrides the title line (stage B2 widgets: "Widget <tool> from <connector>"). */
  title?: string;
  /** The view's badge at the right in `faint` ("2 / 5"). */
  badge?: string;
  /** A live embed: "实时" in `muted`. */
  live?: boolean;
  /** The extension has a right panel: ⤢ opens it. */
  onExpand?(): void;
  state: BlockState;
  failure?: { reason?: string };
  onRetry?(): void;
  /** An embed (EmbedFrame) rather than a rendered view. */
  embed?: boolean;
  children?: ReactNode;
};

export function InlineCard({
  source,
  title,
  badge,
  live,
  onExpand,
  state,
  failure,
  onRetry,
  embed,
  children,
}: InlineCardProps): JSX.Element {
  const t = useDesignT();
  let body: ReactNode;
  if (state === "loading") body = <SkeletonBars />;
  else if (state === "failed")
    body = (
      <LoadFailed
        name={source}
        {...(failure?.reason ? { reason: failure.reason } : {})}
        {...(onRetry ? { onRetry } : {})}
      />
    );
  else body = children;
  return (
    <div className="cb-icard-block">
      <div className="cb-tool-line cb-icard-head" data-part="inline-card-head">
        <span className="cb-tool-label">{title ?? fillCopy(t("card.from"), { name: source })}</span>
        <span className="cb-icard-grow" />
        {badge ? <span className="cb-muted">{badge}</span> : null}
        {live ? <span className="cb-muted">{t("card.live")}</span> : null}
        {onExpand ? (
          <IconButton
            density="dense"
            label={t("card.openInPanel")}
            icon={<Icon name="maximize-2" size={14} />}
            onClick={onExpand}
          />
        ) : null}
      </div>
      <div
        className="cb-icard"
        data-part="inline-card"
        data-cap-part="card"
        data-embed={embed ? "true" : undefined}
        data-state={state}
      >
        <BoxScope kind="inline-card">{body}</BoxScope>
      </div>
    </div>
  );
}

/** A checklist view (todo's card, section and panel): done struck through, the current one dotted. */
export function TaskList({
  items,
  size = "default",
}: {
  items: { id?: string; text: string; state: "done" | "current" | "todo" }[];
  size?: "default" | "large";
}): JSX.Element {
  const t = useDesignT();
  return (
    <ul className="cb-task-list" data-size={size === "large" ? "large" : undefined}>
      {items.map((it, i) => (
        <li key={it.id ?? i} data-state={it.state}>
          {it.state === "current" ? <span className="cb-task-dot" aria-hidden="true" /> : null}
          {it.text}
          {it.state === "done" ? (
            <span className="cb-sr-only">{`（${t("conv.taskDone")}）`}</span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

// ── Properties panel (§6.16.17) ─────────────────────────────────────────────

/** The properties panel: `layout.properties` wide, its sections `space.2` apart, scrolling alone. */
export function PropertiesPanel({ children }: { children?: ReactNode }): JSX.Element {
  const t = useDesignT();
  return (
    // tabIndex -1: the page focuses the area when it opens (m11)
    <aside
      data-conversation-panel=""
      className="cb-properties"
      data-part="properties"
      data-cap-part="properties-panel"
      aria-label={t("props.label")}
      tabIndex={-1}
    >
      {children}
    </aside>
  );
}

export type PropertySectionProps = {
  title: string;
  /** The value at the right of the head ("43%", "6", "2 / 4"). */
  value?: ReactNode;
  /** `muted` value (counts) rather than `ink` (the context ratio). */
  valueTone?: "ink" | "muted";
  /**
   * A note about the section, behind an `info` button after the title: its Tooltip opens on hover,
   * focus or a tap, and the button is described by the text (spec §6.16.17).
   */
  hint?: string;
  state?: BlockState;
  failure?: { reason?: string };
  onRetry?(): void;
  /**
   * Draw the section only while its body renders something (a ready section whose body is a
   * component that returns `null` leaves no titled frame). Checked after every commit, before
   * paint; the section appears as soon as the body draws a node.
   */
  hideWhenEmpty?: boolean;
  children?: ReactNode;
};

/** One section: `panel` ground, radius `md`, padding `space.3`, the head over the body. */
export function PropertySection({
  title,
  value,
  valueTone = "muted",
  hint,
  state = "ready",
  failure,
  onRetry,
  hideWhenEmpty,
  children,
}: PropertySectionProps): JSX.Element {
  const sectionRef = useRef<HTMLElement>(null);
  const headRef = useRef<HTMLHeadingElement>(null);
  const empty = useRendersNothing(
    sectionRef,
    hideWhenEmpty === true && state === "ready",
    (node) => node === headRef.current,
  );
  let body: ReactNode = children;
  if (state === "loading") body = <SkeletonBars widths={[64, 48]} />;
  if (state === "failed")
    body = (
      <LoadFailed
        name={title}
        {...(failure?.reason ? { reason: failure.reason } : {})}
        {...(onRetry ? { onRetry } : {})}
      />
    );
  // In the narrow properties sheet (a box already) a section is a heading and hairline group.
  const inBox = useInBox() !== null;
  return (
    <section
      ref={sectionRef}
      className="cb-property-section"
      data-part="property-section"
      data-cap-part="section"
      data-state={state}
      data-inset={inBox ? "box" : undefined}
      data-empty={empty ? "true" : undefined}
      hidden={empty || undefined}
    >
      <h3 ref={headRef} className="cb-property-head">
        <span className="cb-property-title-line">
          <span className="cb-property-title" data-part="property-title">
            {title}
          </span>
          {hint ? <PropertyHint title={title} hint={hint} /> : null}
        </span>
        {value !== undefined && state !== "failed" ? (
          <span className={valueTone === "muted" ? "cb-muted" : undefined}>{value}</span>
        ) : null}
      </h3>
      <BoxScope kind="property-section">{body}</BoxScope>
    </section>
  );
}

/**
 * A section's hint: an `info` 12 button (its hit area grows past the icon without growing the head)
 * whose Tooltip carries the text. Hover and focus open it; a tap toggles it, since a touch screen
 * neither hovers nor focuses first. The text is also the button's description, so a screen reader
 * hears it without opening anything.
 */
function PropertyHint({ title, hint }: { title: string; hint: string }): JSX.Element {
  const t = useDesignT();
  const id = useId();
  const [open, setOpen] = useState(false);
  // what a touch press found: the Tooltip's own press handlers close it, and a tap toggles it
  const press = useRef<{ touch: boolean; wasOpen: boolean }>({ touch: false, wasOpen: false });
  return (
    <>
      <Tooltip content={hint} open={open} onOpenChange={setOpen} side="bottom">
        <button
          type="button"
          className="cb-property-hint"
          data-part="property-hint"
          aria-label={fillCopy(t("props.hint"), { name: title })}
          aria-describedby={id}
          onPointerDown={(e) => {
            press.current = { touch: e.pointerType === "touch", wasOpen: open };
          }}
          onClick={(e) => {
            if (!press.current.touch) return;
            press.current.touch = false;
            e.preventDefault();
            setOpen(!press.current.wasOpen);
          }}
        >
          <Icon name="info" size={12} />
        </button>
      </Tooltip>
      <span id={id} className="cb-sr-only">
        {hint}
      </span>
    </>
  );
}

/** One labeled row of the Context section's facts (`context-row`). */
function ContextRow({
  label,
  part,
  children,
}: {
  label: string;
  /** The value's part name (`context-last-run`, `context-total`). */
  part?: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <div className="cb-context-row" data-part="context-row">
      <dt className="cb-context-key">{label}</dt>
      <dd className="cb-context-value" data-part={part}>
        {children}
      </dd>
    </div>
  );
}

/**
 * The built-in Context section: the usage meter, then labeled rows (spec §6.16.17): the model, the
 * device with its mark under it, the connectors, the last run and the tokens with sub-agents.
 */
export function ContextSection({
  ratio,
  model,
  device,
  deviceBadge,
  deviceBadgeTone = "warn",
  connectors,
  rounds,
  lastRun,
  total,
}: {
  /** Context usage in percent (0–100). */
  ratio: number;
  model: string;
  /** The device and its state ("MacBook-Pro.local · Online"), worded by the page. */
  device?: string;
  /** A mode mark under the device, as a Badge ("May run outside the sandbox"). */
  deviceBadge?: string;
  /** The mark's tone: `fail` for a danger mark, `default` for a quiet one; default `warn`. */
  deviceBadgeTone?: "default" | "warn" | "fail";
  connectors: string[];
  /** The conversation's turns ("Turn 3 · 2m 14s elapsed"), worded by the page; no row when absent. */
  rounds?: ReactNode;
  /**
   * The last run's parts (duration, tokens; the model only when it differs from `model`), worded
   * by the page and joined with " · "; no row when empty.
   */
  lastRun?: readonly string[];
  /** The conversation's tokens with its sub-agents' (the page words the value). */
  total?: string;
}): JSX.Element {
  const t = useDesignT();
  const pct = Math.max(0, Math.min(100, Math.round(ratio)));
  return (
    <PropertySection title={t("props.context")} value={`${pct}%`} valueTone="ink">
      <UsageMeter label={t("props.context")} pct={pct} />
      <dl className="cb-context-facts" data-part="context-facts">
        <ContextRow label={t("props.model")}>{model}</ContextRow>
        {device || deviceBadge ? (
          <ContextRow label={t("props.device")}>
            {device}
            {deviceBadge ? (
              <span className="cb-context-mark">
                <Badge tone={deviceBadgeTone}>{deviceBadge}</Badge>
              </span>
            ) : null}
          </ContextRow>
        ) : null}
        {connectors.length > 0 ? (
          <ContextRow label={t("props.connectors")}>
            {connectors.join(t("props.listJoin"))}
          </ContextRow>
        ) : null}
        {rounds ? (
          <ContextRow label={t("props.rounds")} part="context-rounds">
            {rounds}
          </ContextRow>
        ) : null}
        {lastRun && lastRun.length > 0 ? (
          <ContextRow label={t("props.lastRun")} part="context-last-run">
            {lastRun.join(" · ")}
          </ContextRow>
        ) : null}
        {total ? (
          <ContextRow label={t("props.total")} part="context-total">
            {total}
          </ContextRow>
        ) : null}
      </dl>
    </PropertySection>
  );
}

/** The built-in Files section: up to `max` rows, then "全部 N 个文件 ›". */
export function FilesSection({
  files,
  total,
  max = 4,
  onOpen,
  onAll,
}: {
  /**
   * `from`: the sub-agent that delivered the file ("from <sub-agent>"); `uploaded`: a person sent
   * it with a message (the "Uploaded" tag).
   */
  files: {
    id: string;
    name: string;
    badge: string;
    size: string;
    from?: string;
    uploaded?: boolean;
    /** Where the file lives in the library: a "View in Files" link icon after the row. */
    href?: string;
  }[];
  total?: number;
  max?: number;
  onOpen(id: string): void;
  onAll(): void;
}): JSX.Element {
  const t = useDesignT();
  const Link = useDesignLink();
  const n = total ?? files.length;
  return (
    <PropertySection title={t("props.files")} value={String(n)}>
      <div className="cb-property-list">
        {files.slice(0, max).map((f) => (
          <div key={f.id} className="cb-property-line" data-part="property-line">
            <button
              type="button"
              className="cb-property-row"
              data-part="property-row"
              title={f.name}
              onClick={() => onOpen(f.id)}
            >
              <TypeBadge label={f.badge} />
              <span className="cb-property-name">{f.name}</span>
              {f.from ? (
                <span className="cb-property-from" data-part="file-from">
                  {fillCopy(t("props.fileFrom"), { name: f.from })}
                </span>
              ) : null}
              {!f.from && f.uploaded ? (
                <span className="cb-property-from" data-part="file-uploaded">
                  {t("files.uploaded")}
                </span>
              ) : null}
              <span className="cb-muted">{f.size}</span>
            </button>
            {f.href ? (
              <Link
                href={f.href}
                className="cb-property-view"
                data-part="view-in-files"
                aria-label={t("files.viewInFiles")}
                title={t("files.viewInFiles")}
              >
                <Icon name="arrow-up-right" size={14} />
              </Link>
            ) : null}
          </div>
        ))}
        <button type="button" className="cb-property-row cb-property-more" onClick={onAll}>
          {fillCopy(t("props.allFiles"), { n })}
          <Icon name="chevron-right" size={12} />
        </button>
      </div>
    </PropertySection>
  );
}

// ── Right panel (§6.16.18) ──────────────────────────────────────────────────

export type RightPanelSwitcher = {
  groups: {
    label?: string;
    /** `tag`: a word after the label (an uploaded file's "Uploaded"). */
    items: { id: string; label: string; icon?: IconName; badge?: string; tag?: string }[];
  }[];
  current: string;
  onSwitch(id: string): void;
};

export type RightPanelProps = {
  title: string;
  /** A type badge before the title (files). */
  badge?: string;
  /** The title becomes a menu of what else can be open; plain text without it. */
  switcher?: RightPanelSwitcher;
  /** Meta after the title in `small` `faint` ("v2 · 刚刚", "2 / 4", a spinner and a duration). */
  meta?: ReactNode;
  onBack?(): void;
  /** Header actions before full screen and close (icon buttons, Stop). */
  actions?: ReactNode;
  /**
   * The full-screen button is left out without it (a loading panel has nothing to expand). It
   * maximises the panel inside the page (`ConversationPage` `rightFull`); while maximised the
   * button reads "退出全屏" / "Exit full screen" (`minimize-2`) and restores it.
   */
  onFullscreen?(): void;
  onClose(): void;
  state?: BlockState;
  failure?: { name?: string; reason?: string };
  onRetry?(): void;
  /** Body padding: `space.4` (default), none (tables, previews) or the sub-agent's `space.4 space.5`. */
  body?: "pad" | "flush" | "subagent";
  /** A footer under the body (the sub-agent's status bar). */
  footer?: ReactNode;
  /**
   * The empty state's line while a ready body renders nothing (an extension component that
   * returns `null`): the panel draws it in the body instead of a blank pane, and drops it as soon
   * as the body draws a node.
   */
  emptyText?: string;
  /** Accessible name of the panel (default: the title). */
  label?: string;
  /** The reference set only: the switcher drawn open in place. */
  referenceSwitcherOpen?: boolean;
  children?: ReactNode;
};

function buildSwitcherEntries(switcher: RightPanelSwitcher | undefined): ConvMenuEntry[] {
  if (!switcher) return [];
  const entries: ConvMenuEntry[] = [];
  switcher.groups.forEach((g, gi) => {
    if (gi > 0) entries.push({ kind: "separator" });
    if (g.label) entries.push({ kind: "label", label: g.label });
    for (const it of g.items) {
      let iconProp: { icon: JSX.Element | IconName } | Record<string, never> = {};
      if (it.badge) iconProp = { icon: <TypeBadge label={it.badge} /> };
      else if (it.icon) iconProp = { icon: it.icon };
      entries.push({
        kind: "item",
        id: it.id,
        label: it.label,
        ...iconProp,
        ...(it.tag ? { tag: it.tag } : {}),
        checked: it.id === switcher.current,
        checkMark: false,
        onSelect: () => switcher.onSwitch(it.id),
      });
    }
  });
  return entries;
}

function renderPanelContent(
  state: BlockState,
  title: string,
  failure: RightPanelProps["failure"],
  onRetry: RightPanelProps["onRetry"],
  children: ReactNode,
): ReactNode {
  if (state === "loading") return <SkeletonBars />;
  if (state === "failed") {
    return (
      <LoadFailed
        name={failure?.name ?? title}
        {...(failure?.reason ? { reason: failure.reason } : {})}
        {...(onRetry ? { onRetry } : {})}
      />
    );
  }
  return children;
}

/** One right panel: an extension panel, a file or a sub-agent; full height, `panel-2`. */
export function RightPanel({
  title,
  badge,
  switcher,
  meta,
  onBack,
  actions,
  onFullscreen,
  onClose,
  state = "ready",
  failure,
  onRetry,
  body = "pad",
  footer,
  emptyText,
  label,
  referenceSwitcherOpen,
  children,
}: RightPanelProps): JSX.Element {
  const t = useDesignT();
  const bodyRef = useRef<HTMLDivElement>(null);
  const emptyRef = useRef<HTMLDivElement>(null);
  const empty = useRendersNothing(
    bodyRef,
    emptyText !== undefined && state === "ready",
    (node) => node === emptyRef.current,
  );
  const full = useRightFull();
  const pushed = useRightPushed();
  // Pushed on a phone the panel draws no back of its own: with a step to go back to (`onBack`) it
  // registers with the shell over the conversation's entry (layer 1), so the shell's back steps
  // within the panel first and closes the right area at the panel's root.
  const back = useRef(onBack);
  back.current = onBack;
  const stepBack = useCallback(() => back.current?.(), []);
  useRegisterShellPage(pushed && onBack !== undefined ? { onBack: stepBack } : {}, 1);
  const entries = buildSwitcherEntries(switcher);
  const titleNode = switcher ? (
    <ConvMenu
      inline={referenceSwitcherOpen === true}
      label={t("panel.switch")}
      size="wide"
      // The reference hangs the menu `space.1` above the head's bottom edge (title bar 48 − 4):
      // 6.5 below the 28-high button centred in the 47-high head.
      sideOffset={6.5}
      trigger={
        <Button variant="ghost" className="cb-rpanel-switch" aria-haspopup="menu">
          <span className="cb-rpanel-title-text">{title}</span>
          <Icon name="chevron-down" size={14} />
        </Button>
      }
      entries={entries}
    />
  ) : (
    <span className="cb-rpanel-title-text cb-rpanel-title-plain" data-part="panel-title">
      {title}
    </span>
  );
  const content = renderPanelContent(state, title, failure, onRetry, children);
  return (
    // A full-height pane holds content like a page (spec §1): no box around what it holds, even
    // when the narrow layout puts the pane in a Sheet.
    <BoxScope kind={null}>
      <aside
        data-conversation-panel=""
        className="cb-rpanel"
        data-part="right-panel"
        data-cap-part="right-panel"
        aria-label={label ?? title}
        tabIndex={-1}
      >
        <header className="cb-rpanel-head" data-part="panel-head">
          {onBack && !pushed ? (
            <IconButton
              label={t("panel.back")}
              icon={<Icon name="chevron-left" size={16} />}
              onClick={onBack}
            />
          ) : null}
          {badge ? <TypeBadge label={badge} /> : null}
          {titleNode}
          {meta !== undefined ? (
            <span className="cb-faint cb-small cb-rpanel-meta" data-part="panel-meta">
              {meta}
            </span>
          ) : null}
          <DragFill className="cb-rpanel-grow" />
          {actions}
          {onFullscreen && !pushed ? (
            <IconButton
              label={t(full ? "panel.exitFullscreen" : "panel.fullscreen")}
              icon={<Icon name={full ? "minimize-2" : "maximize-2"} size={16} />}
              onClick={onFullscreen}
            />
          ) : null}
          {pushed ? null : (
            <IconButton
              label={t("overlay.close")}
              icon={<Icon name="x" size={16} />}
              onClick={onClose}
            />
          )}
        </header>
        <div
          ref={bodyRef}
          className="cb-rpanel-body"
          data-part="panel-body"
          data-pad={state === "ready" ? body : "pad"}
          data-state={state}
          data-empty={empty ? "true" : undefined}
          aria-busy={state === "loading" ? true : undefined}
        >
          {empty ? (
            <div ref={emptyRef} data-part="panel-empty">
              <EmptyState size="panel" text={emptyText ?? ""} />
            </div>
          ) : null}
          {content}
        </div>
        {footer ? <div className="cb-rpanel-footer">{footer}</div> : null}
      </aside>
    </BoxScope>
  );
}

/**
 * Tabs at the top of a panel body (a workbook's sheets): `small`, the current one underlined. A
 * roving tab stop: ← / → (wrapping), Home and End move and select (m13); `controls` is the id of
 * the `role="tabpanel"` element the caller renders under them.
 */
export function PanelTabs({
  items,
  current,
  onSelect,
  label,
  controls,
}: {
  items: { id: string; label: string }[];
  current: string;
  onSelect(id: string): void;
  label: string;
  controls?: string;
}): JSX.Element {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const n = items.length;
    let j = -1;
    if (e.key === "ArrowRight") j = (i + 1) % n;
    else if (e.key === "ArrowLeft") j = (i - 1 + n) % n;
    else if (e.key === "Home") j = 0;
    else if (e.key === "End") j = n - 1;
    if (j < 0) return;
    e.preventDefault();
    const next = items[j];
    if (!next) return;
    refs.current[j]?.focus();
    onSelect(next.id);
  };
  return (
    <div className="cb-panel-tabs" role="tablist" aria-label={label}>
      {items.map((it, i) => (
        <button
          key={it.id}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="tab"
          className="cb-panel-tab"
          aria-selected={it.id === current}
          {...(controls !== undefined ? { "aria-controls": controls } : {})}
          tabIndex={it.id === current ? 0 : -1}
          onClick={() => onSelect(it.id)}
          onKeyDown={(e) => onKeyDown(e, i)}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}
