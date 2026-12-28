import {
  Fragment,
  type MouseEvent,
  type RefObject,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button, IconButton, LinkButton } from "../../controls/index";
import { Icon } from "../../icons/icon";
import { actionSheetItems } from "../../overlays/action-sheet";
import { Menu, type MenuItem, menuActions, type menuLone } from "../../overlays/index";
import { useLongPress } from "../../overlays/long-press";
import { LinkPendingMark, useDesignLink, useDesignT } from "../../provider";
import { useClassForm } from "../../shell/class-forms";
import { DesktopOnly } from "../../shell/desktop-only";
import { Avatar } from "../avatar";
import { MarkImage } from "../object-mark";
import { PersonName } from "../person-name";
import { promotedAction } from "../promoted-action";
import {
  CARD,
  CardKey,
  LINK,
  type ObjectCardAction,
  type ObjectCardLoaded,
  type SheetContent,
  SheetHostContext,
  type Slot,
  sheetSignature,
} from "./types";

export function CardAvatar({
  avatar,
  title,
}: {
  avatar: ObjectCardLoaded["avatar"];
  title: string;
}) {
  if (avatar !== undefined && avatar !== null && "text" in avatar) {
    return (
      <span
        className="cb-object-card-avatar"
        data-part="object-card-avatar"
        data-kind="text"
        aria-hidden="true"
      >
        {[...avatar.text].slice(0, 4).join("")}
      </span>
    );
  }
  if (avatar !== undefined && avatar !== null && "image" in avatar) {
    return (
      <span
        className="cb-object-card-avatar"
        data-part="object-card-avatar"
        data-kind="image"
        aria-hidden="true"
      >
        <MarkImage {...(avatar.image ? { src: avatar.image } : {})} text={title} size={24} />
      </span>
    );
  }
  if (avatar !== undefined && avatar !== null && "icon" in avatar) {
    return (
      <span
        className="cb-object-card-avatar"
        data-part="object-card-avatar"
        data-kind="icon"
        aria-hidden="true"
      >
        <Icon name={avatar.icon} size={16} />
      </span>
    );
  }
  return (
    <span className="cb-object-card-avatar" data-part="object-card-avatar" aria-hidden="true">
      <Avatar value={avatar ?? null} name={title} size={40} />
    </span>
  );
}

/** A card's progress line (spec §6.34): the bar and the mono `done/total`, named for assistive tech. */
export function CardProgress({ done, total }: { done: number; total: number }) {
  const t = useDesignT();
  const share = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0;
  return (
    <span
      className="cb-object-card-progress"
      data-part="object-card-progress"
      role="img"
      aria-label={t("objectCard.progress")
        .replace("{done}", String(done))
        .replace("{total}", String(total))}
    >
      <span className="cb-object-card-progress-bar" data-part="object-card-progress-bar">
        <span style={{ width: `${Math.round(share * 1000) / 10}%` }} />
      </span>
      <span className="cb-object-card-progress-label" aria-hidden="true">
        {`${done}/${total}`}
      </span>
    </span>
  );
}

function CardMetaPart({
  part,
}: {
  part: NonNullable<Exclude<ObjectCardLoaded["meta"], string>>[number];
}) {
  if (typeof part === "string") return <>{part}</>;
  if ("person" in part) {
    return (
      <span className="cb-object-card-meta-person" data-part="object-card-person">
        <PersonName
          name={part.person.name}
          avatarUrl={part.person.avatarUrl}
          initialFrom={part.person.initialFrom}
          size={16}
        />
      </span>
    );
  }
  return (
    <span className="cb-object-card-meta-part" data-tone={part.tone}>
      {part.label}
    </span>
  );
}

export function CardMeta({ meta }: { meta: ObjectCardLoaded["meta"] }) {
  if (meta === undefined) return null;
  if (typeof meta === "string") return <>{meta}</>;
  return (
    <>
      {meta.map((m, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the parts are positional
        <Fragment key={i}>
          {i > 0 ? " · " : null}
          <CardMetaPart part={m} />
        </Fragment>
      ))}
    </>
  );
}

/** Whether `ref`'s text is cut off (an ellipsis or a line clamp), measured after layout. */
export function useClamped(
  ref: RefObject<HTMLElement | null>,
  axis: "x" | "y",
  text: string | undefined,
) {
  const [clamped, setClamped] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measured when the text changes
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const measure = () =>
      setClamped(
        axis === "x" ? el.scrollWidth > el.clientWidth + 1 : el.scrollHeight > el.clientHeight + 1,
      );
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, axis, text]);
  return clamped;
}

function resolveListedItems({
  href,
  primary,
  lone,
  menu,
}: {
  href: string | undefined;
  primary: ObjectCardAction | undefined;
  lone: ReturnType<typeof menuLone>;
  menu: MenuItem[] | undefined;
}): MenuItem[] {
  // Long press supplements the visible actions. Avoid repeating a lone, unlinked action.
  if (href !== undefined) {
    return actionSheetItems({ ...(primary ? { primary } : {}), items: menu ?? [] });
  }
  if (primary === undefined && lone !== undefined) return [];
  return actionSheetItems({ items: menu ?? [] });
}

export function useCardSheet({
  title,
  href,
  primary,
  lone,
  menu,
  waiting,
}: {
  title: string;
  href: string | undefined;
  primary: ObjectCardAction | undefined;
  lone: ReturnType<typeof menuLone>;
  menu: MenuItem[] | undefined;
  waiting: boolean;
}) {
  const form = useClassForm();
  const host = useContext(SheetHostContext);
  const cardKey = useContext(CardKey);
  // Outside a grid the card keeps its own sheet; in a grid it uses the grid's one sheet.
  const [ownSheetOpen, setOwnSheetOpen] = useState(false);
  const listed = resolveListedItems({ href, primary, lone, menu });
  const sheetItems = waiting
    ? listed.map((i) => (i === "separator" ? i : { ...i, disabled: true }))
    : listed;
  const pressable = form === "compact" && sheetItems.length > 0;
  // The grid's sheet runs the card's latest actions, whatever render chose it.
  const latestItems = useRef(sheetItems);
  latestItems.current = sheetItems;
  const hosted = (): SheetContent => ({
    title,
    items: sheetItems.map((i, n) =>
      i === "separator" || !i.onSelect
        ? i
        : {
            ...i,
            onSelect: () => {
              const now = latestItems.current[n];
              if (now !== undefined && now !== "separator") now.onSelect?.();
            },
          },
    ),
  });
  const chosen = host !== null && cardKey !== null && host.chosen === cardKey;
  const signature = sheetSignature({ title, items: sheetItems });
  // biome-ignore lint/correctness/useExhaustiveDependencies: the signature stands for the content
  useLayoutEffect(() => {
    if (chosen && cardKey !== null) host?.update(cardKey, hosted());
  }, [chosen, signature]);
  const hostRef = useRef(host);
  hostRef.current = host;
  useLayoutEffect(
    () => () => {
      if (cardKey !== null) hostRef.current?.release(cardKey);
    },
    [cardKey],
  );
  const openSheet = () => {
    if (host !== null && cardKey !== null) host.choose(cardKey, hosted());
    else setOwnSheetOpen(true);
  };
  const press = useLongPress(openSheet, { enabled: pressable });
  return { host, pressable, ownSheetOpen, setOwnSheetOpen, sheetItems, press };
}

/**
 * The description sits over the stretched link (so its tooltip shows) and passes a click on to
 * the link: a plain click navigates as the link does; Ctrl / Cmd / Shift or the middle button
 * open a new tab as a link would. A click that ends a text selection in this line stays one.
 */
export function openFromCardText(e: MouseEvent<HTMLParagraphElement>) {
  const sel = window.getSelection?.();
  const p = e.currentTarget;
  const selecting =
    sel !== null &&
    sel !== undefined &&
    !sel.isCollapsed &&
    ((sel.anchorNode !== null && p.contains(sel.anchorNode)) ||
      (sel.focusNode !== null && p.contains(sel.focusNode)));
  if (selecting) return;
  const link = p.closest(CARD)?.querySelector<HTMLAnchorElement>(LINK) ?? null;
  if (link === null) return;
  if (e.button === 1 || e.ctrlKey || e.metaKey || e.shiftKey) {
    e.preventDefault();
    window.open(link.href, "_blank", "noopener,noreferrer");
    return;
  }
  if (e.button === 0) link.click();
}

export function useCardFocusLeave(liRef: RefObject<HTMLLIElement | null>, slot: Slot | null) {
  // Leaving the grid with focus inside (deleted from its own menu, filtered out while focused):
  // this cleanup runs before the card's elements are removed, so it can still see where focus is
  // (the card, or its open menu, a portal named by the trigger's aria-controls) and tell the grid,
  // which hands focus to the neighbour card instead of letting it fall to the body.
  const slotRef = useRef(slot);
  slotRef.current = slot;
  useLayoutEffect(
    () => () => {
      const li = liRef.current;
      const active = document.activeElement;
      if (li === null || active === null || active === document.body) return;
      const menuId = li.querySelector('[aria-haspopup="menu"]')?.getAttribute("aria-controls");
      const openMenu = menuId ? document.getElementById(menuId) : null;
      if (li.contains(active) || openMenu?.contains(active)) slotRef.current?.onLeaveWithFocus();
    },
    [liRef],
  );
}

export function CardHead({
  avatar,
  title,
  mono,
  href,
  chips,
  state,
  nameRef,
  nameId,
  nameClamped,
  tabIndex,
}: {
  avatar: ObjectCardLoaded["avatar"];
  title: string;
  mono: boolean | undefined;
  href: string | undefined;
  chips: ObjectCardLoaded["chips"];
  state: ObjectCardLoaded["state"];
  nameRef: RefObject<HTMLSpanElement | null>;
  nameId: string;
  nameClamped: boolean;
  tabIndex: number | undefined;
}) {
  const Link = useDesignLink();
  return (
    <span className="cb-object-card-head" data-part="object-card-head">
      <CardAvatar avatar={avatar} title={title} />
      {href === undefined ? (
        <span
          ref={nameRef}
          id={nameId}
          className="cb-object-card-name"
          data-part="object-card-name"
          data-static="true"
          tabIndex={-1}
          data-mono={mono ? "true" : undefined}
          {...(nameClamped ? { title } : {})}
        >
          {title}
        </span>
      ) : (
        <Link
          href={href}
          className="cb-object-card-link"
          data-part="object-card-link"
          {...(tabIndex !== undefined ? { tabIndex } : {})}
        >
          <span
            ref={nameRef}
            id={nameId}
            className="cb-object-card-name"
            data-part="object-card-name"
            data-mono={mono ? "true" : undefined}
            {...(nameClamped ? { title } : {})}
          >
            {title}
          </span>
          <LinkPendingMark />
        </Link>
      )}
      {chips !== undefined && chips.length > 0 ? (
        <span className="cb-object-card-chips" data-part="object-card-chips">
          {chips.map((c) => (
            <span key={c.label} className="cb-object-chip" data-tone={c.tone ?? "neutral"}>
              {c.label}
            </span>
          ))}
        </span>
      ) : null}
      {state ? (
        <span
          className="cb-object-card-state"
          data-part="object-card-state"
          data-tone={state.tone}
          title={state.label}
        >
          {state.label}
        </span>
      ) : null}
    </span>
  );
}

export function CardControls({
  primary,
  menu,
  lone,
  busy,
  waiting,
  menuLoading,
  tabIndex,
  nameId,
  liRef,
}: {
  primary: ObjectCardAction | undefined;
  menu: MenuItem[] | undefined;
  lone: ReturnType<typeof menuLone>;
  busy: boolean;
  waiting: boolean;
  menuLoading: boolean;
  tabIndex: number | undefined;
  nameId: string;
  liRef: RefObject<HTMLLIElement | null>;
}) {
  const t = useDesignT();
  const actions = menuActions(menu ?? []);
  const buttons: ObjectCardAction[] = [];
  if (primary) buttons.push(primary);
  if (lone) buttons.push(promotedAction(lone, menuLoading));

  /** A button of the card, keyed by its slot: 0 the primary (else the lone item), 1 the lone item. */
  const renderButton = (a: ObjectCardAction, i: number) => {
    const control =
      a.href !== undefined && !busy ? (
        <LinkButton
          key={i}
          href={a.href}
          variant="default"
          density="dense"
          aria-describedby={nameId}
          {...(tabIndex !== undefined ? { tabIndex } : {})}
        >
          {a.label}
        </LinkButton>
      ) : (
        <Button
          key={i}
          variant="default"
          density="dense"
          loading={a.loading === true || (busy && i === 0 && primary !== undefined)}
          disabled={waiting}
          tabIndex={tabIndex}
          aria-describedby={nameId}
          {...(a.onSelect ? { onClick: a.onSelect } : {})}
        >
          {a.label}
        </Button>
      );
    return a.desktopOnly ? <DesktopOnly key={i}>{control}</DesktopOnly> : control;
  };

  return (
    <>
      {buttons.map(renderButton)}
      {actions.length > 0 && lone === undefined ? (
        <Menu
          items={menu ?? []}
          // A menu item that removed this card: the trigger is gone, so the grid moves focus to
          // the neighbour card instead of the menu returning it to nowhere.
          onCloseAutoFocus={(e) => {
            if (liRef.current === null || !liRef.current.isConnected) e.preventDefault();
          }}
          trigger={
            <IconButton
              label={t("shell.moreActions")}
              icon={
                menuLoading ? (
                  <span className="cb-btn-spin" aria-hidden="true">
                    <Icon name="spinner" size={14} />
                  </span>
                ) : (
                  <Icon name="more-horizontal" />
                )
              }
              density="dense"
              variant="default"
              disabled={waiting}
              aria-busy={menuLoading ? true : undefined}
              tabIndex={tabIndex}
              aria-describedby={nameId}
            />
          }
        />
      ) : null}
    </>
  );
}
