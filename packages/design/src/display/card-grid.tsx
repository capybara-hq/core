import {
  type KeyboardEvent,
  type ReactNode,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Switch } from "../controls/index";
import { ActionSheet } from "../overlays/action-sheet";
import { menuLone } from "../overlays/index";
import { useDesignT } from "../provider";
import { useClassForm } from "../shell/class-forms";
import { menuWithoutDesktopOnly } from "../shell/desktop-only";
import { useManagementHandoff } from "../shell/touch";
import { AvatarStack } from "./avatar-stack";
import {
  CardControls,
  CardHead,
  CardMeta,
  CardProgress,
  openFromCardText,
  useCardFocusLeave,
  useCardSheet,
  useClamped,
} from "./card-grid/parts";
import {
  CardKey,
  cardTabIndex,
  columnsOf,
  flatten,
  holderOf,
  LINK,
  LOADED_CARD,
  moveTo,
  type ObjectCardLoaded,
  type ObjectCardProps,
  type SheetContent,
  type SheetHost,
  SheetHostContext,
  SKELETON_CARDS,
  SlotContext,
  sheetSignature,
} from "./card-grid/types";
import { EmptyState, type EmptyStateProps } from "./empty-state";
import { useFocusFallback } from "./focus-fallback";
import { ListEnd, ListMoreButton, type ListMoreProps } from "./list-end";
import { SkeletonBox, SkeletonText, useSkeletonAnnounces } from "./skeleton";

export type { ObjectCardAction, ObjectCardLoaded, ObjectCardProps } from "./card-grid/types";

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

/**
 * One card of a {@link CardGrid} (spec §6.34): a single box (`panel`, the `line-card` hairline,
 * radius `md`) holding the avatar or icon, the name, a two-line description, one meta line, one
 * primary action and the ⋯ menu, nothing boxed inside it. The name is the card's one link,
 * stretched over the card so the whole card opens `href`; the primary and the menu sit above it,
 * beside the link (never nested in it), so pressing them does not navigate. `{ loading: true }`
 * draws the skeleton card.
 *
 * Compact cards keep the link and visible actions in one column. Long press and the
 * context menu also offer the actions in a shared sheet when available.
 */
export function ObjectCard(props: ObjectCardProps) {
  if (props.loading === true) return <SkeletonCard />;
  return <LoadedCard {...props} />;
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
  // The native touch shell gets no desktop-only action or menu item (§6.72)
  const handoff = useManagementHandoff();
  const primary = givenPrimary?.desktopOnly === true && handoff === true ? undefined : givenPrimary;
  const menu = givenMenu === undefined ? undefined : menuWithoutDesktopOnly(givenMenu, handoff);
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
  useCardFocusLeave(liRef, slot);
  // Outside a grid every control stays in the tab order; inside, only the holder card's.
  const tabIndex = cardTabIndex(slot);
  const lone = oneButton && primary !== undefined ? undefined : menuLone(menu ?? []);
  const primaryLoading = primary?.loading === true;
  const waiting = primaryLoading || busy;
  // The spinner goes where the running action is: the primary, else the menu (or its lone item).
  const menuLoading = busy && !primaryLoading && primary === undefined;
  const { host, pressable, ownSheetOpen, setOwnSheetOpen, sheetItems, press } = useCardSheet({
    title,
    href,
    primary,
    lone,
    menu,
    waiting,
  });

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
        <CardHead
          avatar={avatar}
          title={title}
          mono={mono}
          href={href}
          chips={chips}
          state={state}
          nameRef={nameRef}
          nameId={nameId}
          nameClamped={nameClamped}
          tabIndex={tabIndex}
        />
        {description ? (
          // biome-ignore lint/a11y/useKeyWithClickEvents: a pointer convenience; the card's link is the keyboard way in
          <p
            ref={descRef}
            className="cb-object-card-desc"
            data-part="object-card-description"
            {...(descClamped ? { title: description } : {})}
            onClick={openFromCardText}
            onAuxClick={openFromCardText}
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
            <CardMeta meta={meta} />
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
          <CardControls
            primary={primary}
            menu={menu}
            lone={lone}
            busy={busy}
            waiting={waiting}
            menuLoading={menuLoading}
            tabIndex={tabIndex}
            nameId={nameId}
            liRef={liRef}
          />
        </span>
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
