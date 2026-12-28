import type { ReactNode } from "react";
import type { AvatarValue, MenuItem } from "./primitives.js";

// ---- page templates (the host prepends the scope crumbs to `header.path`) ----

/** The icons a header button may lead with (a create action's `plus`, …). */
export type HeaderButtonIcon =
  | "plus"
  | "download"
  | "upload"
  | "refresh"
  | "settings"
  | "external-link"
  | "copy"
  | "share"
  | "link"
  | "archive"
  | "filter"
  | "square-pen"
  | "trash-2";
type HeaderButton = {
  label: string;
  /** A leading icon (such as `plus` on a create action). */
  icon?: HeaderButtonIcon;
  variant: "primary" | "secondary" | "default";
  shortcut?: string;
  loading?: boolean;
  disabled?: boolean;
};
/** A header button (`onSelect`) or link (`href`), or a menu of more actions. */
export type PageAction =
  | (HeaderButton & { onSelect?(): void; href?: undefined })
  | (HeaderButton & { href: string; onSelect?: undefined })
  | { menu: MenuItem[]; label: string };
/**
 * A page's head. `path` is what comes after the host's own crumbs (the org and this page's
 * name); a segment with `href` is a link, the last one is the current place.
 */
export interface PageHeader {
  path?: { label: string; href?: string }[];
  title: string;
  description?: string;
  count?: ReactNode;
  status?: ReactNode;
  actions?: PageAction[];
  tabs?: {
    id: string;
    label: string;
    count?: number;
    href?: string;
    onSelect?(): void;
  }[];
  activeTab?: string;
  search?: { label: string; value: string; onChange(v: string): void };
}
export interface ActionRowProps {
  unsaved?: number;
  errors?: number;
  cancel?: { label: string; onSelect(): void; disabled?: boolean };
  secondary?: ActionButton;
  primary: ActionButton;
}
interface ActionButton {
  label: string;
  onSelect(): void;
  shortcut?: string;
  loading?: boolean;
  disabled?: boolean;
}
export interface EmptyStateProps {
  /** Specific feedback replaces decorative brand art. Compact rows remain text-only. */
  reason?: "no-results" | "forbidden" | "error";
  text: string;
  hint?: string;
  action?:
    | (HeaderButton & { onSelect?(): void; href?: undefined })
    | (HeaderButton & { href: string; onSelect?: undefined });
  size?: "page" | "panel" | "compact";
}
export interface ListMoreProps {
  onLoadMore?: (() => void) | undefined;
  hasMore?: boolean | undefined;
  loadingMore?: boolean | undefined;
  loadMoreError?: string | null | undefined;
}
/**
 * A list's view choice (all / mine / a type): chips on compact, a Segmented above the list from
 * 600 (five options or fewer). Never also a Segmented or Tabs in `filters`.
 */
export interface ListScope {
  label: string;
  value: string;
  options: { value: string; label: string; avatar?: AvatarValue; count?: number }[];
  onChange(value: string): void;
}
export interface ListPageProps {
  header: PageHeader;
  actionRow?: ActionRowProps;
  variant?: "objects" | "records" | "cards";
  listLabel?: string;
  empty?: EmptyStateProps;
  loading?: boolean;
  filters?: ReactNode;
  filterCount?: number;
  scope?: ListScope;
  more?: ListMoreProps;
  children?: ReactNode;
}
export interface TabsProps {
  items: {
    id: string;
    label: string;
    count?: number | string;
    badge?: string;
    alert?: boolean;
    disabled?: boolean;
    href?: string;
  }[];
  value: string;
  onChange?: (id: string) => void;
  label: string;
  look?: "underline" | "segmented-compact";
}
/** A block a loading detail page draws in place of the tab's content, in the loaded block's shape. */
export type LoadingBlockShape =
  | { kind: "lines"; lines?: number }
  | { kind: "list"; items?: number }
  | { kind: "key-value"; rows?: number; columns?: 1 | 2; keyWidth?: string }
  | { kind: "buttons"; count?: number; help?: boolean };
export interface DetailPageProps {
  header: PageHeader;
  tabs?: TabsProps | undefined;
  facts?: ReactNode;
  loading?: {
    /** Facts placeholders: true, or the loaded facts' shape (rows, key width, columns, a lead line). */
    facts?: boolean | { rows?: number; keyWidth?: string; columns?: 1 | 2; lead?: boolean };
    blocks?: number;
    /** The tab's known structure, drawn in a gap-16 stack (instead of `blocks`). */
    content?: LoadingBlockShape[];
    /** Stat card placeholders for header metrics that come with the data. */
    stats?: number;
  };
  children?: ReactNode;
}
export interface FormPageProps {
  header: PageHeader;
  actionRow: ActionRowProps;
  create?: boolean;
  loading?: boolean;
  children?: ReactNode;
}
export interface FormSectionProps {
  id: string;
  title: string;
  marks?: ReactNode;
  description?: string;
  layout?: "stacked";
  flush?: boolean;
  loading?: { fields: number };
  children?: ReactNode;
}
export interface SettingsPageProps {
  header: PageHeader;
  nav: {
    group: string;
    items: { id: string; label: string; href: string; count?: number }[];
  }[];
  activeNav: string;
  actionRow?: ActionRowProps;
  children?: ReactNode;
}
