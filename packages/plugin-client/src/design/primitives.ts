import type { ReactNode } from "react";

// The props below are hand-written minimal copies of the design system's (frozen per
// CLIENT_API_VERSION); tools/checks tests prove each is compatible with the design component.

export interface ButtonProps {
  density?: "dense";
  variant?: "primary" | "secondary" | "default" | "ghost" | "danger" | "danger-solid";
  loading?: boolean;
  shortcut?: string;
  disabled?: boolean;
  type?: "button" | "submit" | "reset";
  title?: string;
  "aria-label"?: string;
  onClick?: () => void;
  children?: ReactNode;
}
export interface BadgeProps {
  wrap?: boolean;
  tone?: "default" | "accent" | "warn" | "fail" | "count";
  children?: ReactNode;
}
export interface IconProps {
  name: string;
  size?: 16 | 14 | 12;
  label?: string;
}
export interface KeyValueProps {
  variant?: "facts";
  rows: { k: ReactNode; v: ReactNode }[];
  keyWidth?: `${number}ch`;
  columns?: 1 | 2;
}
export interface KbdProps {
  children?: ReactNode;
}
export interface LogoProps {
  scale?: 2 | 3 | 6;
  tone?: "accent" | "muted";
  wordmark?: boolean;
}
export interface SpinnerProps {
  label?: string;
  size?: 12 | 16;
}
export interface StackProps {
  gap?: 0 | 4 | 8 | 12 | 16 | 24 | 32;
  direction?: "column" | "row";
  align?: "start" | "center" | "end" | "stretch" | "baseline";
  justify?: "start" | "center" | "end" | "between";
  wrap?: boolean;
  children?: ReactNode;
}
export interface CheckboxProps {
  checked: boolean | "indeterminate";
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
}
export interface CopyCodeProps {
  label: string;
  value: string;
}
export interface CopyFieldProps {
  label: string;
  value: string;
  help?: string;
}
export interface RadioGroupProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  options: { value: string; label: ReactNode; description?: string; disabled?: boolean }[];
}
export interface SwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  /** The switch's accessible name (a switch draws no text of its own). */
  label: string;
  disabled?: boolean;
  id?: string;
  "aria-describedby"?: string;
}
export interface TextProps {
  as?: "span" | "h3";
  variant?: "h1" | "h2" | "h3" | "body" | "small" | "micro" | "prose";
  tone?: "ink" | "muted" | "faint" | "accent" | "ok" | "fail" | "warn";
  truncate?: boolean;
  pre?: boolean;
  icon?: string;
  title?: string;
  children?: ReactNode;
}
export interface TooltipProps {
  content: ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  sideOffset?: number;
  children: React.ReactElement;
}
export interface PropertySectionProps {
  title: string;
  value?: ReactNode;
  valueTone?: "ink" | "muted";
  state?: "loading" | "ready" | "failed";
  failure?: { reason?: string };
  onRetry?(): void;
  children?: ReactNode;
}
export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}
export interface SelectProps {
  /** Keep the option filter available even on short lists. */
  searchable?: boolean;
  options: SelectOption[];
  value?: string;
  /** The chosen value, as a native select's change event carries it (`.target.value`). */
  onChange?: (e: { target: { value: string } }) => void;
  disabled?: boolean;
  /** Shown while the value matches no option. */
  placeholder?: string;
  density?: "dense" | "default" | "prominent";
  "aria-label"?: string;
  "aria-labelledby"?: string;
}
/** One item of a {@link MenuProps} menu (a page header's `menu` action too). */
export type MenuItem =
  | ({
      label: string;
      shortcut?: string;
      danger?: boolean;
      disabled?: boolean;
      checked?: boolean;
      description?: string;
    } & (
      | { onSelect(): void; href?: undefined; submenu?: undefined }
      | { href: string; onSelect?(): void; submenu?: undefined }
      | { submenu: MenuItem[]; onSelect?: undefined; href?: undefined }
    ))
  | "separator";
export interface MenuProps {
  trigger: React.ReactElement<Record<string, unknown>>;
  items: MenuItem[];
  side?: "bottom" | "right";
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** The menu's accessible name. */
  label?: string;
}
export interface PopoverProps {
  trigger: React.ReactElement<Record<string, unknown>>;
  children: ReactNode;
  active?: boolean;
  flush?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

// ---- avatars and people ----

/** One of the ten preset animals an agent may wear. */
export type AvatarPresetId =
  | "capybara"
  | "black-bear"
  | "panda"
  | "elephant"
  | "fox"
  | "owl"
  | "penguin"
  | "rabbit"
  | "turtle"
  | "whale";
/** An agent's preset, an image route, or `null` for the name's initial. */
export type AvatarValue =
  | { kind: "preset"; id: AvatarPresetId }
  | { kind: "image"; src: string }
  | null;
export interface AvatarProps {
  /** A preset, an image route, a key from this plugin's plugin.json icons, or null for the initial. */
  value: AvatarValue | { pluginIcon: string };
  name: string;
  size: 16 | 24 | 28 | 40 | 64;
  shape?: "square" | "circle";
}
/** One member of an {@link AvatarStackProps} stack: a person (a circle) or an agent (a square). */
export interface AvatarStackItem {
  kind: "person" | "agent";
  name: string;
  avatar?: AvatarValue;
}
export interface AvatarStackProps {
  items: AvatarStackItem[];
  size?: 16 | 24;
  /** The most avatars drawn; the rest fold into `+N`. */
  max?: number;
  label?: string;
}
export interface PersonNameProps {
  name: string;
  avatarUrl: string | null;
  size: 16 | 24;
  secondary?: string;
}
