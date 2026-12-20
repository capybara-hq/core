import {
  Children,
  createContext,
  Fragment,
  isValidElement,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button, IconButton, LinkButton, Switch } from "../controls/index";
import { Icon } from "../icons/icon";
import type { IconName } from "../icons/paths";
import { ActionSheet, actionSheetItems } from "../overlays/action-sheet";
import { Menu, type MenuItem, menuActions, menuLone } from "../overlays/index";
import { useLongPress } from "../overlays/long-press";
import { LinkPendingMark, useDesignLink, useDesignT } from "../provider";
import { ClassForms, useClassForm } from "../shell/class-forms";
import { menuWithoutDesktopOnly } from "../shell/desktop-only";
import { useTouch } from "../shell/touch";
import { Avatar, type AvatarValue } from "./avatar";
import { AvatarStack, type AvatarStackItem } from "./avatar-stack";
import { EmptyState, type EmptyStateProps } from "./empty-state";
import { useFocusFallback } from "./focus-fallback";
import { ListEnd, ListMoreButton, type ListMoreProps } from "./list-end";
import { MarkImage } from "./object-mark";
import { type PersonLike, PersonName } from "./person-name";
import { SkeletonBox, SkeletonText, useSkeletonAnnounces } from "./skeleton";

/** A card's one primary action (spec §6.34): a `dense` `default` button, or a link. */
export type ObjectCardAction = {
  label: string;
  href?: string;
  onSelect?(): void;
  /** The action is running: the Button's loading state, and the card's other buttons wait. */
  loading?: boolean;
  /** An admin's configuration action: absent on a touch device (§6.72). */
  desktopOnly?: boolean;
};

/** One loaded card (spec §6.34). */
export type ObjectCardLoaded = {
  /**
   * An agent's `Avatar` at 40 (`null`, or left out: the initial square of `title`), `{ icon }`
   * for an object without a picture (a 40 px tile on `selected` with the 16 px icon), or
   * `{ image }` for a thing a plugin brings (a channel connection): the plugin's declared icon at
   * 24 on that tile, the initial of `title` without one or when it fails to load (maintainer
   * decision 2026-11-08). `{ text }` is a short code drawn whole on that tile (a project's key,
   * "ACC"; mono, at most four characters shown).
   */
  avatar?: AvatarValue | { icon: IconName } | { image: string | null } | { text: string };
  title: string;
  /** The title in the mono face (package names and ids), as `ObjectRow.mono`. */
  mono?: boolean;
  /**
   * Scope / kind chips and attention chips after the title, the same contract and look as
   * `ObjectRow.chips`; they wrap in the title line. On a phone's grouped row only the `warn`
   * chips stay (attention facts); the neutral ones are left out.
   */
  chips?: { label: string; tone?: "neutral" | "warn" }[];
  /**
   * The object is being changed (an install, an update, an enable), as `ObjectRow.busy`: the
   * spinner sits on the primary action, else on the ⋯ menu (or its lone item); the card's buttons
   * wait and the card is `aria-busy`.
   */
  busy?: boolean;
  /**
   * The detail page: the whole card opens it (the name is the card's one link). Left out for a
   * viewer who may not open the detail (a read-only list): the name is plain text, the card has
   * no hover and opens nothing.
   */
  href?: string;
  /** Prose, clamped to two lines; the full text is the line's `title` when it is cut off. */
  description?: string;
  /**
   * One mono line; as a list, the parts are joined with " · " and a `{ label, tone: "warn" }` part
   * is drawn in `warn` (as ObjectRow's meta), a `tone: "fail"` one in `fail`; a `{ person }` part
   * is a `PersonName` 16 (an agent's owner, spec §6.34).
   */
  meta?: string | (string | { label: string; tone: "warn" | "fail" } | { person: PersonLike })[];
  /**
   * How far the object is (a project's done / total items): a thin bar with the mono `done/total`
   * label, the foot's first line. `total` 0 draws an empty bar.
   */
  progress?: { done: number; total: number };
  /** Who works on the object (people and agents), an `AvatarStack` 24 at the foot's start. */
  members?: AvatarStackItem[];
  /**
   * The object's state at the head's right (运行中, 出错, 已停用): a mono `small` label, `ok` /
   * `warn` / `fail` in their color, `muted` in `faint` (as ObjectRow's state, §6.17).
   */
  state?: { label: string; tone: "ok" | "warn" | "fail" | "muted" };
  /** The card's one primary action (开始会话, 用它创建, 查看), beside the link, never inside it. */
  primary?: ObjectCardAction;
  /** The ⋯ menu (spec §6.7: no menu of one; a lone safe item is drawn as a second button). */
  menu?: MenuItem[];
  /**
   * At most one button beside the ⋯ (spec §6.34, maintainer decision 2026-11-09: the connector
   * cards): with a `primary`, a lone safe menu item stays in the ⋯ menu instead of becoming a
   * second button. Without a primary it is still drawn as the card's one button.
   */
  oneButton?: boolean;
  /**
   * An on / off switch in the card's action area, before its buttons (a marketplace source's
   * enable / disable). `label` names it for assistive technology; it waits while `loading` or `busy`.
   */
  toggle?: {
    label: string;
    checked: boolean;
    onChange(next: boolean): void;
    disabled?: boolean;
    loading?: boolean;
  };
  /** The `li`'s id: a page anchor (`#connector-<id>`) that scrolls to this card. */
  id?: string;
  loading?: false;
};

/** A loaded card, or `{ loading: true }`: a skeleton card in the same anatomy. */
export type ObjectCardProps = ObjectCardLoaded | { loading: true };

/** Skeleton cards a loading grid shows: two rows of three at the content width. */
const SKELETON_CARDS = 6;

/**
 * The roving tab stop of a CardGrid (spec §6.34): whether this card's controls are in the tab
 * order, and how the card tells the grid that focus entered it (also from its menu, a portal).
 */
type Slot = {
  holder: boolean;
  onFocusCard(): void;
  /** The card is going away with focus inside it (its link, its buttons, its open menu). */
  onLeaveWithFocus(): void;
};
const SlotContext = createContext<Slot | null>(null);

/** What the grid's one action sheet shows for the chosen card. */
type SheetContent = { title: string; items: MenuItem[] };
/**
 * The grid's one action sheet (spec §6.34 "Phones"): a card chooses it with its content and keeps
 * it current while chosen; the grid draws one sheet for all its cards.
 */
type SheetHost = {
  chosen: string | null;
  choose(key: string, content: SheetContent): void;
  /** The chosen card's content changed (a primary started or stopped running). */
  update(key: string, content: SheetContent): void;
  /** The card went away: a sheet it chose closes. */
  release(key: string): void;
};
const SheetHostContext = createContext<SheetHost | null>(null);

/** What a sheet's content draws, to tell a real change from a re-render. */
const sheetSignature = ({ title, items }: SheetContent) =>
  JSON.stringify([
    title,
    items.map((i) => (i === "separator" ? i : [i.label, i.href, i.disabled, i.danger])),
  ]);
/** The card's key in its grid, written on its `li` so the grid can find its link. */
const CardKey = createContext<string | null>(null);

const LINK = '[data-part="object-card-link"]';
const CARD = '[data-part="object-card"]';
/** The cards the arrows move between: skeleton cards have no link and take no part. */
const LOADED_CARD = `${CARD}:not([data-skeleton="true"])`;

/** One child of the grid with a key unique in the grid (fragments flattened). */
type Entry = { key: string; node: ReactNode; holdable: boolean };

/**
 * The grid's children as a flat list: fragments are opened (their keys prefix their children's),
 * so a page may pass `<>{agents}{templates}</>`. A child holds the stop unless it is a skeleton
 * card (`ObjectCard loading`) or not an element.
 */
function flatten(children: ReactNode, prefix = ""): Entry[] {
  const out: Entry[] = [];
  Children.toArray(children).forEach((child, i) => {
    if (isValidElement(child) && child.type === Fragment) {
      const el = child as ReactElement<{ children?: ReactNode }>;
      out.push(...flatten(el.props.children, `${prefix}${String(el.key ?? i)}/`));
      return;
    }
    const key = `${prefix}${isValidElement(child) && child.key !== null ? child.key : i}`;
    const holdable =
      isValidElement(child) && (child.props as { loading?: unknown }).loading !== true;
    out.push({ key, node: child, holdable });
  });
  return out;
}

/**
 * The card holding the tab stop: the stored card while it is there; when it has gone (deleted,
 * filtered out), its neighbour, the card now at its place (else the new last card); else the first.
 */
function holderOf(keys: string[], stop: string | null, lastIndex: number): string | undefined {
  if (stop !== null && keys.includes(stop)) return stop;
  if (stop !== null && keys.length > 0) return keys[Math.min(lastIndex, keys.length - 1)];
  return keys[0];
}

/** Cards in the first visual row: the grid's column count (at least 1). */
function columnsOf(cards: HTMLElement[]): number {
  const first = cards[0]?.getBoundingClientRect().top;
  if (first === undefined) return 1;
  let n = 0;
  for (const c of cards) {
    if (Math.abs(c.getBoundingClientRect().top - first) > 1) break;
    n += 1;
  }
  return Math.max(1, n);
}

/** The card the key moves to from `at`, or `at` when it stays (roving focus by row). */
function moveTo(key: string, at: number, count: number, cols: number): number | null {
  const last = count - 1;
  switch (key) {
    case "ArrowRight":
      return Math.min(last, at + 1);
    case "ArrowLeft":
      return Math.max(0, at - 1);
    case "ArrowDown": {
      if (at + cols <= last) return at + cols;
      // a short last row: the last card, when it lies in a later row
      return Math.floor(last / cols) > Math.floor(at / cols) ? last : at;
    }
    case "ArrowUp":
      return at - cols >= 0 ? at - cols : at;
    case "Home":
      return 0;
    case "End":
      return last;
    default:
      return null;
  }
}

/**
 * A responsive grid of {@link ObjectCard}s on the page ground (spec §6.34, ruling P4-15): `auto-fill`
 * columns at least `layout.card-min` wide, `space.3` apart, one column on phones; no box around it,
 * one box per card. Roving focus by row: the grid is one tab stop, the card last reached (the first
 * by default); ← / → move to the previous / next card, ↑ / ↓ to the card above / below (the last
 * card when a short last row has none below), Home / End to the first / last; Tab then goes through
 * that card's link, primary and menu and leaves the grid. The stop belongs to a card (its key): when
 * that card goes away it moves to the neighbour, and so does focus if it was inside the card. The
 * children are a flat list of keyed cards (fragments are opened). `loading` (true: six cards, or a count)
 * draws skeleton cards in the card's anatomy and marks the list busy; `empty` draws the EmptyState
 * instead of the grid. Loading wins over empty. A grid with more pages (`onLoadMore`, `hasMore`,
 * `loadingMore`, `loadMoreError`; {@link ListMoreProps}) reads the next one as its end comes into
 * view on phones (a skeleton row, a failure with Retry, in the grouped card) and draws Load more
 * under the grid from 600 up.
 */
export function CardGrid({
  variant,
  label,
  loading,
  empty,
  children,
  ...more
}: {
  variant?: "content";
  label: string;
  loading?: boolean | number;
  empty?: EmptyStateProps;
  children?: ReactNode;
} & ListMoreProps) {
  const t = useDesignT();
  const announces = useSkeletonAnnounces();
  const [stop, setStop] = useState<string | null>(null);
  const [sheet, setSheet] = useState<({ key: string } & SheetContent) | null>(null);
  const form = useClassForm();
  const listRef = useRef<HTMLUListElement>(null);
  /** The holder's position at the last render: where its neighbour will be if it goes. */
  const lastIndex = useRef(0);
  /** A card that went away with focus inside it, until the grid has handed focus on. */
  const lostFocus = useRef(false);
  const isLoading = loading !== undefined && loading !== false;
  const entries = isLoading || empty ? [] : flatten(children);
  const keys = entries.filter((e) => e.holdable).map((e) => e.key);
  const holder = holderOf(keys, stop, lastIndex.current);
  // The held card went away: the stop moves to its neighbour, and if focus was in the card (its
  // link, its buttons, its menu), focus follows to the neighbour's link instead of falling to body.
  useLayoutEffect(() => {
    if (holder !== undefined) lastIndex.current = keys.indexOf(holder);
    if (stop !== null && holder !== stop) setStop(holder ?? null);
    if (!lostFocus.current) return;
    lostFocus.current = false;
    if (holder === undefined) return;
    const active = document.activeElement;
    if (active === null || active === document.body || !active.isConnected) {
      listRef.current
        ?.querySelector<HTMLElement>(`[data-card-key="${CSS.escape(holder)}"] ${LINK}`)
        ?.focus();
    }
  });
  if (isLoading) {
    const count = loading === true ? SKELETON_CARDS : Number(loading);
    return (
      <ul className="cb-card-grid" data-part="card-grid" aria-label={label} aria-busy="true">
        {Array.from({ length: count }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the skeleton cards are positional
          <SkeletonCard key={i} announce={i === 0 && announces ? t("table.loading") : undefined} />
        ))}
      </ul>
    );
  }
  if (empty) return <EmptyState {...empty} />;
  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    const target = e.target as HTMLElement;
    if (!target.matches(LINK) || e.altKey || e.metaKey || e.shiftKey) return;
    const items = Array.from(
      e.currentTarget.querySelectorAll<HTMLElement>(`:scope > ${LOADED_CARD}`),
    );
    const at = items.findIndex((c) => c.contains(target));
    if (at < 0) return;
    const to = moveTo(e.key, at, items.length, columnsOf(items));
    if (to === null) return;
    e.preventDefault();
    items[to]?.querySelector<HTMLElement>(LINK)?.focus();
  };
  const host: SheetHost = {
    chosen: sheet?.key ?? null,
    choose: (key, content) => setSheet({ key, ...content }),
    update: (key, content) =>
      setSheet((cur) =>
        cur?.key === key && sheetSignature(cur) !== sheetSignature(content)
          ? { key, ...content }
          : cur,
      ),
    release: (key) => setSheet((cur) => (cur?.key === key ? null : cur)),
  };
  return (
    <SheetHostContext.Provider value={host}>
      <ul
        data-variant={variant}
        ref={listRef}
        className="cb-card-grid"
        data-part="card-grid"
        aria-label={label}
        aria-busy={more.loadingMore === true ? true : undefined}
        onKeyDown={onKeyDown}
      >
        {entries.map((entry) =>
          variant === "content" ? (
            <li key={entry.key}>{entry.node}</li>
          ) : (
            <SlotContext.Provider
              // Keyed by the child's own key, so a card keeps its state (and the stop) when the list
              // is filtered or reordered.
              key={entry.key}
              value={{
                holder: entry.key === holder,
                onFocusCard: () => {
                  if (entry.holdable) setStop(entry.key);
                },
                onLeaveWithFocus: () => {
                  lostFocus.current = true;
                },
              }}
            >
              <CardKey.Provider value={entry.key}>{entry.node}</CardKey.Provider>
            </SlotContext.Provider>
          ),
        )}
        <ListEnd more={more} skeleton={<SkeletonCard end />} />
      </ul>
      <ListMoreButton more={more} />
      {form === "compact" || sheet !== null ? (
        // One sheet for the grid, beside the list: mounted while a card is chosen, so leaving
        // compact with the sheet up does not drop it.
        <ActionSheet
          open={sheet !== null}
          onOpenChange={(o) => {
            if (!o) setSheet(null);
          }}
          title={sheet?.title ?? t("overlay.actions")}
          items={sheet?.items ?? []}
        />
      ) : null}
    </SheetHostContext.Provider>
  );
}

/**
 * The skeleton card: the loaded card's boxes, each text a bar slot (spec §6.29). `end`: the row a
 * grid with more pages shows at its end while the next page loads (the end's status announces).
 */
function SkeletonCard({ announce, end }: { announce?: string | undefined; end?: boolean }) {
  return (
    <li
      className="cb-object-card"
      data-part="object-card"
      data-cap-part="card"
      data-skeleton="true"
      data-end={end ? "skeleton" : undefined}
      aria-hidden={end ? true : undefined}
    >
      <span className="cb-object-card-head" data-part="object-card-head">
        <span className="cb-object-card-avatar" data-part="object-card-avatar" aria-hidden="true">
          <SkeletonBox part="block" height={40} width={40} />
        </span>
        <span className="cb-object-card-name" data-part="object-card-name">
          <SkeletonText width="45%" />
        </span>
      </span>
      <span className="cb-object-card-desc" data-part="object-card-description">
        <SkeletonText width="100%" />
        <SkeletonText width="55%" />
      </span>
      <span className="cb-object-card-foot" data-part="object-card-foot">
        <span className="cb-object-card-meta" data-part="object-card-meta">
          <SkeletonText width="45%" size="small" />
        </span>
        <SkeletonBox part="dense" width={72} />
      </span>
      {announce ? <span className="cb-sr-only">{announce}</span> : null}
    </li>
  );
}

function CardAvatar({ avatar, title }: { avatar: ObjectCardLoaded["avatar"]; title: string }) {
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
function CardProgress({ done, total }: { done: number; total: number }) {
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

/**
 * One card of a {@link CardGrid} (spec §6.34): a single box (`panel`, the `line-card` hairline,
 * radius `md`) holding the avatar or icon, the name, a two-line description, one meta line, one
 * primary action and the ⋯ menu, nothing boxed inside it. The name is the card's one link,
 * stretched over the card so the whole card opens `href`; the primary and the menu sit above it,
 * beside the link (never nested in it), so pressing them does not navigate. `{ loading: true }`
 * draws the skeleton card.
 *
 * Below 600 (spec §6.34 "Phones", responsive system spec §2.3) the card is a row of the grid's one
 * grouped card, restyled from the same DOM: the name over one muted line and a chevron. A card with
 * `href` mounts no buttons there (they live in `ClassForms`' wide copy); its primary and menu open
 * as an ActionSheet on a long press or a context menu instead. A card without `href` keeps its
 * buttons, and a card with nothing to offer leaves the browser's context menu alone.
 */
export function ObjectCard(props: ObjectCardProps) {
  if (props.loading === true) return <SkeletonCard />;
  return <LoadedCard {...props} />;
}

/** Whether `ref`'s text is cut off (an ellipsis or a line clamp), measured after layout. */
function useClamped(ref: RefObject<HTMLElement | null>, axis: "x" | "y", text: string | undefined) {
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

function LoadedCard({
  avatar,
  title,
  mono,
  chips,
  busy = false,
  href,
  description,
  meta,
  state,
  primary: givenPrimary,
  menu: givenMenu,
  oneButton = false,
  toggle,
  progress,
  members,
  id,
}: ObjectCardLoaded) {
  const Link = useDesignLink();
  const t = useDesignT();
  // A touch device gets no desktop-only action or menu item (§6.72)
  const touch = useTouch();
  const primary = givenPrimary?.desktopOnly === true && touch === true ? undefined : givenPrimary;
  const menu = givenMenu === undefined ? undefined : menuWithoutDesktopOnly(givenMenu, touch);
  const slot = useContext(SlotContext);
  const cardKey = useContext(CardKey);
  const nameId = useId();
  const liRef = useRef<HTMLLIElement>(null);
  const nameRef = useRef<HTMLSpanElement>(null);
  // A primary that goes under the focus (a pressed "Ask to turn on", once asked): focus moves to
  // the card's link, else its name
  const { region: footFocus } = useFocusFallback<HTMLSpanElement>(
    () =>
      liRef.current?.querySelector<HTMLElement>('[data-part="object-card-link"]') ??
      nameRef.current,
  );
  const descRef = useRef<HTMLParagraphElement>(null);
  // The tooltips carry the full text only when it is cut off.
  const nameClamped = useClamped(nameRef, "x", title);
  const descClamped = useClamped(descRef, "y", description);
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
      const menu = menuId ? document.getElementById(menuId) : null;
      if (li.contains(active) || menu?.contains(active)) slotRef.current?.onLeaveWithFocus();
    },
    [],
  );
  // Outside a grid every control stays in the tab order; inside, only the holder card's.
  const tabIndex = slot === null ? undefined : slot.holder ? 0 : -1;
  const actions = menuActions(menu ?? []);
  const lone = oneButton && primary !== undefined ? undefined : menuLone(menu ?? []);
  const primaryLoading = primary?.loading === true;
  const waiting = primaryLoading || busy;
  // The spinner goes where the running action is: the primary, else the menu (or its lone item).
  const menuLoading = busy && !primaryLoading && primary === undefined;
  const buttons: ObjectCardAction[] = [];
  if (primary) buttons.push(primary);
  if (lone) {
    buttons.push({
      label: lone.label,
      ...(menuLoading ? { loading: true } : {}),
      ...(lone.href !== undefined ? { href: lone.href } : {}),
      ...(lone.onSelect ? { onSelect: lone.onSelect } : {}),
    });
  }
  const form = useClassForm();
  const host = useContext(SheetHostContext);
  // Outside a grid the card keeps its own sheet; in a grid it uses the grid's one sheet.
  const [ownSheetOpen, setOwnSheetOpen] = useState(false);
  // Compact (spec §6.34 "Phones", responsive system spec §2.3): a linked card draws no button and
  // offers its primary and menu in the sheet; a card without a link keeps its one button (the
  // primary, else the lone item) and offers the rest of its menu there. A running primary makes
  // every item wait, as the wide card's buttons do.
  const listed: MenuItem[] =
    href !== undefined
      ? actionSheetItems({ ...(primary ? { primary } : {}), items: menu ?? [] })
      : primary === undefined && lone !== undefined
        ? []
        : actionSheetItems({ items: menu ?? [] });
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
  /** The card's link, from an element inside the card. */
  const linkOf = (el: Element) => el.closest(CARD)?.querySelector<HTMLAnchorElement>(LINK) ?? null;
  // The description sits over the stretched link (so its tooltip shows) and passes a click on to
  // the link: a plain click navigates as the link does; Ctrl / Cmd / Shift or the middle button
  // open a new tab as a link would. A click that ends a text selection in this line stays one.
  const openFromText = (e: MouseEvent<HTMLParagraphElement>) => {
    const sel = window.getSelection?.();
    const p = e.currentTarget;
    const selecting =
      sel !== null &&
      sel !== undefined &&
      !sel.isCollapsed &&
      ((sel.anchorNode !== null && p.contains(sel.anchorNode)) ||
        (sel.focusNode !== null && p.contains(sel.focusNode)));
    if (selecting) return;
    const link = linkOf(p);
    if (link === null) return;
    if (e.button === 1 || e.ctrlKey || e.metaKey || e.shiftKey) {
      e.preventDefault();
      window.open(link.href, "_blank", "noopener,noreferrer");
      return;
    }
    if (e.button === 0) link.click();
  };
  /** A button of the card, keyed by its slot: 0 the primary (else the lone item), 1 the lone item. */
  const button = (a: ObjectCardAction, i: number) =>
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
  const controls = (
    <>
      {buttons.map(button)}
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
  return (
    <>
      <li
        ref={liRef}
        id={id}
        className="cb-object-card"
        data-part="object-card"
        data-cap-part="card"
        data-card-key={cardKey ?? undefined}
        aria-busy={busy ? true : undefined}
        onFocus={slot === null ? undefined : () => slot.onFocusCard()}
        {...press}
      >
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
        {description ? (
          // biome-ignore lint/a11y/useKeyWithClickEvents: a pointer convenience; the card's link is the keyboard way in
          <p
            ref={descRef}
            className="cb-object-card-desc"
            data-part="object-card-description"
            {...(descClamped ? { title: description } : {})}
            onClick={openFromText}
            onAuxClick={openFromText}
          >
            {description}
          </p>
        ) : null}
        {progress ? <CardProgress {...progress} /> : null}
        <span className="cb-object-card-foot" data-part="object-card-foot" {...footFocus}>
          {members !== undefined && members.length > 0 ? (
            <span className="cb-object-card-members" data-part="object-card-members">
              <AvatarStack items={members} size={24} />
            </span>
          ) : null}
          <span className="cb-object-card-meta" data-part="object-card-meta">
            {meta === undefined
              ? null
              : typeof meta === "string"
                ? meta
                : meta.map((m, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: the parts are positional
                    <Fragment key={i}>
                      {i > 0 ? " · " : null}
                      {typeof m === "string" ? (
                        m
                      ) : "person" in m ? (
                        <span className="cb-object-card-meta-person" data-part="object-card-person">
                          <PersonName
                            name={m.person.name}
                            avatarUrl={m.person.avatarUrl}
                            initialFrom={m.person.initialFrom}
                            size={16}
                          />
                        </span>
                      ) : (
                        <span className="cb-object-card-meta-part" data-tone={m.tone}>
                          {m.label}
                        </span>
                      )}
                    </Fragment>
                  ))}
          </span>
          {toggle ? (
            <Switch
              label={toggle.label}
              checked={toggle.checked}
              onChange={toggle.onChange}
              disabled={toggle.disabled === true || toggle.loading === true || busy}
              tabIndex={tabIndex}
              aria-describedby={nameId}
            />
          ) : null}
          {/* Interaction differs per class (spec §6.64): buttons from 600, the action sheet below. */}
          <ClassForms
            compact={href === undefined && buttons[0] !== undefined ? button(buttons[0], 0) : null}
            wide={controls}
          />
        </span>
        {href === undefined ? null : (
          <span
            className="cb-object-card-chevron"
            data-part="object-card-chevron"
            aria-hidden="true"
          >
            <Icon name="chevron-right" size={16} />
          </span>
        )}
      </li>
      {host === null && (pressable || ownSheetOpen) ? (
        // Beside the row, not inside it: the sheet's own presses never reach the row's long press.
        <ActionSheet
          open={ownSheetOpen}
          onOpenChange={setOwnSheetOpen}
          title={title}
          items={sheetItems}
        />
      ) : null}
    </>
  );
}
