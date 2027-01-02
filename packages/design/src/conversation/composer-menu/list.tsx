import { type JSX, type RefObject, useId } from "react";
import { movedOverList } from "../../controls/active-option";
import { Badge } from "../../display/basic";
import { ObjectMark } from "../../display/object-mark";
import { SkeletonBox, SkeletonText } from "../../display/skeleton";
import { Icon } from "../../icons/icon";
import { useDesignLink, useDesignT } from "../../provider";
import { TypeBadge, typeBadge } from "../files";
import { Spinner } from "../prose";
import type {
  ComposerMenuController,
  ComposerMenuItem,
  ComposerMenuProps,
  ComposerMenuShownGroup,
  ComposerMenuShownItem,
} from "./types";

function renderLeadGraphic(item: ComposerMenuItem): JSX.Element | null {
  if (item.mark) {
    return (
      <ObjectMark
        text={item.mark.text}
        {...(item.mark.image ? { image: item.mark.image } : {})}
        size={24}
      />
    );
  }
  if (item.file) return <TypeBadge label={typeBadge(item.file.name, "")} />;
  if (item.icon) return <Icon name={item.icon} size={16} />;
  return null;
}

/** The lead of a row: the icon, the connector's mark, or the file's type. */
export function Lead({ item }: { item: ComposerMenuItem }): JSX.Element {
  return (
    <span className="cb-cmm-lead" data-part="composer-menu-lead" aria-hidden="true">
      {renderLeadGraphic(item)}
    </span>
  );
}

function Row({
  row,
  controller,
}: {
  row: ComposerMenuShownItem;
  controller: ComposerMenuController;
}): JSX.Element {
  const { item, domId, active } = row;
  return (
    // biome-ignore lint/a11y/useFocusableInteractive: an option of the composer's combobox, which keeps the focus (aria-activedescendant)
    // biome-ignore lint/a11y/useKeyWithClickEvents: the combobox (the composer textarea) handles the keys
    <div
      id={domId}
      role="option"
      className="cb-cmm-item"
      data-part="composer-menu-item"
      aria-selected={active}
      aria-labelledby={`${domId}-label${item.badge ? ` ${domId}-badge` : ""}`}
      {...(item.description ? { "aria-describedby": `${domId}-desc` } : {})}
      {...(item.drill && !item.disabled ? { "aria-keyshortcuts": "ArrowRight" } : {})}
      {...(item.disabled ? { "aria-disabled": true, "data-disabled": "true" } : {})}
      {...(item.description ? { "data-described": "true" } : {})}
      // the composer keeps the focus (and its caret) through a click
      onMouseDown={(e) => e.preventDefault()}
      onMouseMove={(e) => {
        if (movedOverList(e) && !active && !item.disabled) controller.hover(row.key);
      }}
      onClick={() => controller.pick(item)}
    >
      <Lead item={item} />
      <span className="cb-cmm-body">
        <span className="cb-cmm-head">
          <span className="cb-cmm-label" id={`${domId}-label`}>
            {item.label}
          </span>
          {item.hint ? (
            <span className="cb-cmm-hint" data-part="composer-menu-hint">
              {item.hint}
            </span>
          ) : null}
        </span>
        {item.description ? (
          <span className="cb-cmm-desc" data-part="composer-menu-desc" id={`${domId}-desc`}>
            {item.description}
          </span>
        ) : null}
      </span>
      {item.badge ? (
        <span className="cb-cmm-badge" data-part="composer-menu-badge" id={`${domId}-badge`}>
          <Badge tone="warn">{item.badge}</Badge>
        </span>
      ) : null}
      {item.drill && !item.disabled ? (
        <button
          type="button"
          className="cb-cmm-drill"
          data-part="composer-menu-drill"
          aria-label={item.drill.label}
          // a pointer shortcut: the → key drills, the tab order skips it
          tabIndex={-1}
          // the composer keeps the focus through a click
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            item.drill?.onDrill();
          }}
        >
          <Icon name="chevron-right" size={16} />
        </button>
      ) : null}
    </div>
  );
}

export function LoadingRows() {
  return (
    <>
      {[80, 56, 72].map((width) => (
        <div
          key={width}
          className="cb-cmm-item"
          data-described="true"
          data-part="composer-menu-skeleton"
          aria-hidden="true"
        >
          <span className="cb-cmm-lead">
            <SkeletonBox part="mark" width={24} height={24} />
          </span>
          <span className="cb-cmm-body">
            <SkeletonText width={width} />
            <SkeletonText size="small" width="45%" />
          </span>
        </div>
      ))}
    </>
  );
}

function Group({
  g,
  controller,
  sheet,
}: {
  g: ComposerMenuShownGroup;
  controller: ComposerMenuController;
  sheet: boolean;
}): JSX.Element {
  const id = useId();
  const rows = g.loading ? (
    <LoadingRows />
  ) : (
    g.items.map((row) => <Row key={row.key} row={row} controller={controller} />)
  );
  return (
    // biome-ignore lint/a11y/useSemanticElements: a labelled group of a listbox's options, not a fieldset
    <div role="group" className="cb-cmm-group" {...(g.label ? { "aria-labelledby": id } : {})}>
      {g.label ? (
        <div
          id={id}
          className={sheet ? "cb-sheet-group-heading" : "cb-cmm-group-label"}
          data-part="composer-menu-label"
        >
          {g.label}
        </div>
      ) : null}
      {/* the sheet's rows stand on the sheet group's ground (§6.59) */}
      {sheet ? <div className="cb-sheet-group cb-cmm-rows">{rows}</div> : rows}
    </div>
  );
}

/** The guidance under the list: a muted line and the next step's link, which closes the menu. */
function Notice({
  notice,
  onClose,
}: {
  notice: NonNullable<ComposerMenuProps["notice"]>;
  onClose(): void;
}): JSX.Element {
  const Link = useDesignLink();
  return (
    <div className="cb-cmm-notice" data-part="composer-menu-notice">
      {notice.text ? <span>{notice.text}</span> : null}
      {notice.action ? (
        // the link (a keyboard Enter clicks it too) closes the menu as it navigates
        // biome-ignore lint/a11y/noStaticElementInteractions: the click comes from the link inside
        // biome-ignore lint/a11y/useKeyWithClickEvents: the link handles the keyboard itself
        <span onClick={onClose}>
          <Link href={notice.action.href} className="cb-text-link">
            {notice.action.label}
          </Link>
        </span>
      ) : null}
    </div>
  );
}

function ListStatus({
  loading,
  rows,
  empty,
}: {
  loading?: boolean | undefined;
  rows: number;
  empty: string;
}): JSX.Element | null {
  const t = useDesignT();
  if (loading) {
    return (
      <div className="cb-cmm-loading" data-part="composer-menu-loading">
        <Spinner label={t("composerMenu.loading")} />
        <span>{t("composerMenu.loading")}</span>
      </div>
    );
  }
  if (rows === 0) {
    return (
      <div className="cb-cmm-empty" data-part="composer-menu-empty">
        {empty}
      </div>
    );
  }
  return null;
}

/** The listbox with its groups, then the loading row or the empty line in a live region. */
export function List({
  p,
  controller,
  title,
  sheet,
}: {
  p: ComposerMenuProps;
  controller: ComposerMenuController;
  title: string;
  sheet?: boolean;
}): JSX.Element {
  const t = useDesignT();
  const loadingGroup = controller.shown.some((g) => g.loading);
  const rows = controller.shown.reduce((n, g) => n + g.items.length, 0);
  return (
    <>
      <div
        id={controller.listboxId}
        role="listbox"
        aria-label={title}
        className="cb-cmm-list"
        data-part="composer-menu-list"
      >
        {controller.shown.map((g) => (
          <Group key={g.id} g={g} controller={controller} sheet={sheet === true} />
        ))}
      </div>
      {/* always mounted, so the empty line and the loading row are announced */}
      <div role="status" className="cb-cmm-status">
        {loadingGroup ? (
          <span className="cb-sr-only">{t("composerMenu.loading")}</span>
        ) : (
          <ListStatus loading={p.loading} rows={rows} empty={p.empty} />
        )}
      </div>
      {p.notice ? <Notice notice={p.notice} onClose={p.onClose} /> : null}
    </>
  );
}

/** The second level's head "‹ title": a back button and the level's title. */
export function LevelHead({
  level,
}: {
  level: NonNullable<ComposerMenuProps["level"]>;
}): JSX.Element {
  const t = useDesignT();
  return (
    <div className="cb-cmm-level" data-part="composer-menu-level">
      <button
        type="button"
        className="cb-cmm-back"
        data-part="composer-menu-back"
        aria-label={t("composerMenu.back")}
        // the composer keeps the focus through a click
        tabIndex={-1}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => level.onBack()}
      >
        <Icon name="chevron-left" size={16} />
      </button>
      <span className="cb-cmm-level-title">{level.title}</span>
    </div>
  );
}

/** The footer's key hints (from 841 up): the menu switches as buttons, the rest as text. */
export function Footer({
  p,
  controller,
}: {
  p: ComposerMenuProps;
  controller: ComposerMenuController;
}): JSX.Element {
  const t = useDesignT();
  const sep = (
    <span className="cb-cmm-sep" aria-hidden="true">
      ·
    </span>
  );
  const keyText = (k: string, label: string) => (
    <>
      <span className="cb-cmm-key">{k}</span> {label}
    </>
  );
  const switchTo = (kind: "at" | "slash", k: string, label: string) =>
    p.onSwitch ? (
      <button
        type="button"
        className="cb-cmm-switch"
        data-part="composer-menu-switch"
        aria-pressed={p.kind === kind}
        // a pointer shortcut: the keys switch by typing the trigger, the tab order skips it
        tabIndex={-1}
        // the composer keeps the focus through a click
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => p.onSwitch?.(kind)}
      >
        {keyText(k, label)}
      </button>
    ) : (
      <span>{keyText(k, label)}</span>
    );
  return (
    <div className="cb-cmm-foot" data-part="composer-menu-foot">
      {switchTo("at", "@", t("composerMenu.footAt"))}
      {sep}
      {switchTo("slash", "/", t("composerMenu.hint.slash"))}
      {sep}
      <span>{keyText("↑↓", t("composerMenu.hint.move"))}</span>
      {sep}
      {!p.level && controller.shown.some((g) => g.items.some((r) => r.item.drill)) ? (
        <>
          <span data-part="composer-menu-drill-hint">{t("composerMenu.footDrill")}</span>
          {sep}
        </>
      ) : null}
      <span>{keyText("↵", t("composerMenu.hint.pick"))}</span>
      {sep}
      <span>{keyText("esc", t("composerMenu.hint.close"))}</span>
      <span className="cb-cmm-grow" />
      {p.kind === "plus" ? null : (
        <span className="cb-cmm-type" data-part="composer-menu-type">
          {t("composerMenu.typeToSearch")}
        </span>
      )}
    </div>
  );
}

export function SearchField({
  p,
  controller,
  field,
}: {
  p: ComposerMenuProps;
  controller: ComposerMenuController;
  field: RefObject<HTMLInputElement | null>;
}): JSX.Element {
  const t = useDesignT();
  const label = p.searchLabel ?? t("composerMenu.search");
  const activeDom = controller.shown.flatMap((g) => g.items).find((r) => r.active)?.domId;
  return (
    <input
      ref={field}
      type="search"
      className="cb-cmm-search"
      data-part="composer-menu-search"
      aria-label={label}
      placeholder={label}
      value={p.query}
      aria-controls={controller.listboxId}
      {...(activeDom ? { "aria-activedescendant": activeDom } : {})}
      autoComplete="off"
      spellCheck={false}
      onChange={(e) => p.onQueryChange?.(e.target.value)}
      onKeyDown={(e) => {
        controller.onFieldKeyDown(e);
      }}
    />
  );
}
