import { Fragment, useState } from "react";
import { Button, IconButton, LinkButton, Switch } from "../controls/index";
import { Icon } from "../icons/icon";
import { ActionSheet } from "../overlays/action-sheet";
import type { MenuItem } from "../overlays/index";
import { LinkPendingMark, useDesignLink, useDesignT } from "../provider";
import { ClassForms, useClassForm } from "../shell/class-forms";
import { EmptyState, type EmptyStateProps } from "./empty-state";
import { ObjectMark } from "./object-mark";
import { rowActionsLabel } from "./row-actions-label";
import { SkeletonBox, SkeletonText } from "./skeleton";

/** One part of a provider's meta line: a plain fact, or one that explains a problem. */
export type ProviderMetaPart = string | { text: string; tone: "warn" | "fail" };

/**
 * An action of a provider row (at most two): a navigation (`href`, drawn as a `LinkButton`) or an
 * action (`onSelect`, a default `Button`), dense. `ariaLabel` names the provider ("Configure OpenAI").
 */
export type ProviderAction = { label: string; ariaLabel?: string } & (
  | { href: string; onSelect?: undefined }
  | { onSelect(): void; href?: undefined; loading?: boolean; disabled?: boolean }
);

export type ProviderRow = {
  id: string;
  /** The plugin's icon (`image`), else the initial of `text` (spec §6.17). */
  mark: { text: string; image?: string | null };
  title: string;
  /** The name links here (the provider's extension page). */
  href?: string;
  /** The facts the page knows about this provider, joined with " · " on one line. */
  meta?: ProviderMetaPart[];
  /**
   * Only what the switch cannot say (spec §6.33a): nothing while a switch row is on and serving;
   * a row without a switch always says its state.
   */
  state?: { label: string; tone?: "warn" | "fail" | "accent" };
  actions?: ProviderAction[];
  /** The switch, always last; its `label` names the provider ("Enable OpenAI"). */
  toggle?: { checked: boolean; label: string; disabled?: boolean; onChange(next: boolean): void };
};

export type ProviderListProps = {
  /** The list's accessible name. */
  label: string;
  rows: ProviderRow[];
  /** The panel empty state (spec §6.18) when there are no rows. */
  empty?: string | Omit<EmptyStateProps, "size">;
};

/**
 * The providers of a capability page (spec §6.33a): one row per provider, every row the same line,
 * drawn with the flush `ItemList`'s plain row (§6.33) in a fixed slot order: the mark, the name
 * over one meta line, the state word, at most two dense actions, then the switch in a column of its
 * own (a row without one keeps the column empty when another row has a switch, so actions and
 * switches line up). Below 600 the state word moves under the name and the actions fold into the
 * row's ⋯ (an ActionSheet) when the row has a switch or more than one action.
 */
export function ProviderList({ label, rows, empty }: ProviderListProps) {
  if (rows.length === 0) {
    if (empty === undefined || empty === "") return null;
    return typeof empty === "string" ? (
      <EmptyState size="panel" text={empty} />
    ) : (
      <EmptyState {...empty} size="panel" />
    );
  }
  const switches = rows.some((r) => r.toggle !== undefined);
  return (
    <ul
      className="cb-item-list cb-provider-list"
      data-part="provider-list"
      data-inset="flush"
      aria-label={label}
    >
      {rows.map((r) => (
        <ProviderListRow key={r.id} row={r} switchColumn={switches} />
      ))}
    </ul>
  );
}

function ProviderListRow({ row: r, switchColumn }: { row: ProviderRow; switchColumn: boolean }) {
  const Link = useDesignLink();
  const form = useClassForm();
  const actions = (r.actions ?? []).slice(0, 2);
  const meta = r.meta ?? [];
  // Before hydration both placements of the state word are drawn and CSS shows one; after it,
  // only the one of the window's form.
  const stateHere = (place: "line" | "end") =>
    r.state !== undefined && form !== (place === "line" ? "wide" : "compact") ? (
      <span
        className={
          place === "line" ? "cb-provider-state-line" : "cb-item-list-status cb-provider-state"
        }
        data-part={place === "line" ? "provider-state-line" : "provider-state"}
        data-tone={r.state.tone ?? "default"}
      >
        {r.state.label}
      </span>
    ) : null;
  const lineState = stateHere("line");
  return (
    <li className="cb-item-list-row cb-provider-row" data-part="provider-row">
      <ObjectMark text={r.mark.text} image={r.mark.image ?? null} size={28} />
      <span className="cb-item-list-text">
        {r.href ? (
          <Link href={r.href} className="cb-item-list-title" data-part="provider-name">
            {r.title}
            <LinkPendingMark />
          </Link>
        ) : (
          <span className="cb-item-list-title" data-part="provider-name">
            {r.title}
          </span>
        )}
        {meta.length > 0 || lineState !== null ? (
          <span className="cb-item-list-meta cb-provider-meta" data-part="provider-meta">
            {lineState}
            {meta.map((part, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the parts are positional
              <Fragment key={i}>
                {i > 0 || lineState !== null ? (
                  <span
                    className={i === 0 ? "cb-provider-state-sep" : undefined}
                    aria-hidden="true"
                  >
                    {" · "}
                  </span>
                ) : null}
                {typeof part === "string" ? (
                  <span>{part}</span>
                ) : (
                  <span data-tone={part.tone}>{part.text}</span>
                )}
              </Fragment>
            ))}
          </span>
        ) : null}
      </span>
      {stateHere("end")}
      {actions.length > 0 ? (
        <RowActions
          title={r.title}
          actions={actions}
          fold={r.toggle !== undefined || actions.length > 1}
        />
      ) : null}
      {r.toggle !== undefined ? (
        <span className="cb-provider-switch" data-part="provider-switch">
          <Switch
            label={r.toggle.label}
            checked={r.toggle.checked}
            onChange={r.toggle.onChange}
            {...(r.toggle.disabled !== undefined ? { disabled: r.toggle.disabled } : {})}
          />
        </span>
      ) : null}
      {r.toggle === undefined && switchColumn ? (
        <span className="cb-provider-switch" data-part="provider-switch" aria-hidden="true" />
      ) : null}
    </li>
  );
}

function actionButton(a: ProviderAction) {
  if (a.href !== undefined) {
    return (
      <LinkButton
        key={a.label}
        href={a.href}
        density="dense"
        {...(a.ariaLabel !== undefined ? { "aria-label": a.ariaLabel } : {})}
      >
        {a.label}
      </LinkButton>
    );
  }
  return (
    <Button
      key={a.label}
      density="dense"
      onClick={a.onSelect}
      {...(a.loading !== undefined ? { loading: a.loading } : {})}
      {...(a.disabled !== undefined ? { disabled: a.disabled } : {})}
      {...(a.ariaLabel !== undefined ? { "aria-label": a.ariaLabel } : {})}
    >
      {a.label}
    </Button>
  );
}

/**
 * A row's actions: dense buttons from 600 up; below 600, folded into the row's ⋯ and its action
 * sheet when the row also has a switch or more than one action (a lone action stays a button).
 */
function RowActions({
  title,
  actions,
  fold,
}: {
  title: string;
  actions: ProviderAction[];
  fold: boolean;
}) {
  const t = useDesignT();
  const [open, setOpen] = useState(false);
  const buttons = <span className="cb-item-list-actions">{actions.map(actionButton)}</span>;
  if (!fold) return buttons;
  const busy = actions.some((a) => a.href === undefined && a.loading === true);
  const items: MenuItem[] = actions.map((a) =>
    a.href !== undefined
      ? { label: a.label, href: a.href }
      : {
          label: a.label,
          onSelect: a.onSelect,
          ...(a.disabled === true || a.loading === true ? { disabled: true } : {}),
        },
  );
  return (
    <ClassForms
      compact={
        <>
          <IconButton
            label={rowActionsLabel(t, title)}
            icon={
              busy ? (
                <span className="cb-btn-spin" aria-hidden="true">
                  <Icon name="spinner" size={14} />
                </span>
              ) : (
                <Icon name="more-horizontal" />
              )
            }
            density="dense"
            variant="default"
            part="provider-menu"
            disabled={busy}
            aria-busy={busy ? true : undefined}
            onClick={() => setOpen(true)}
          />
          <ActionSheet open={open} onOpenChange={setOpen} title={title} items={items} />
        </>
      }
      wide={buttons}
    />
  );
}

/**
 * The provider list while it loads (spec §6.33a `loading`): `rows` rows in the loaded list's own
 * `ul` and row boxes, each the mark tile, a 30% name bar over a 55% meta bar, and a switch slot,
 * so nothing moves when the data lands.
 */
export function LoadingProviderList({ rows }: { rows: number }) {
  return (
    <ul
      className="cb-item-list cb-provider-list"
      data-part="provider-list"
      data-inset="flush"
      data-loading="true"
      aria-hidden="true"
    >
      {Array.from({ length: Math.max(1, rows) }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
        <li key={i} className="cb-item-list-row cb-provider-row" data-part="provider-row">
          <span className="cb-provider-mark-slot" data-part="provider-mark-slot">
            <SkeletonBox part="block" width={28} height={28} />
          </span>
          <span className="cb-item-list-text">
            <SkeletonText width="30%" />
            <span className="cb-provider-meta-slot">
              <SkeletonText width="55%" size="small" />
            </span>
          </span>
          <span className="cb-provider-switch" data-part="provider-switch">
            <SkeletonBox part="block" width={32} height={20} />
          </span>
        </li>
      ))}
    </ul>
  );
}
