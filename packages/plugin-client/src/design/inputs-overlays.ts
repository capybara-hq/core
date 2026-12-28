import type { ReactNode } from "react";
import type { AvatarValue } from "./primitives.js";

// ---- inputs ----

export interface InputProps {
  value?: string;
  placeholder?: string;
  /** The text, as a native input's change event carries it (`.target.value`). */
  onChange?: (e: { target: { value: string } }) => void;
  disabled?: boolean;
  invalid?: boolean;
  type?: "text" | "email" | "url" | "number" | "search" | "password" | "date" | "time";
  name?: string;
  id?: string;
  maxLength?: number;
  autoFocus?: boolean;
  readOnly?: boolean;
  "aria-label"?: string;
  "aria-describedby"?: string;
  density?: "dense" | "default" | "prominent";
  prefix?: ReactNode;
  suffix?: ReactNode;
}
export interface TextareaProps {
  value?: string;
  placeholder?: string;
  onChange?: (e: { target: { value: string } }) => void;
  disabled?: boolean;
  rows?: number;
  maxLength?: number;
  readOnly?: boolean;
  id?: string;
  name?: string;
  code?: boolean;
  "aria-label"?: string;
  "aria-describedby"?: string;
}
export interface FieldProps {
  label: string;
  required?: boolean;
  optional?: boolean;
  help?: string;
  error?: string;
  count?: { value: number; max: number };
  onReset?: () => void;
  action?: ReactNode;
  children: React.ReactElement<Record<string, unknown>>;
}
export interface SegmentedProps {
  options: { value: string; label: string }[];
  value: string;
  onChange: (v: string) => void;
  label: string;
  density?: "dense" | "default" | "prominent";
  fill?: boolean;
}
export interface PrincipalOption {
  kind: "person" | "agent";
  id: string;
  name: string;
  avatar?: AvatarValue;
  hint?: string;
  disabled?: boolean;
}
export interface PrincipalPickerProps {
  options: PrincipalOption[];
  /** The chosen ids. */
  value: string[];
  onChange(ids: string[]): void;
  multiple?: boolean;
  placeholder?: string;
  groups?: boolean;
  onSearch?(query: string): void;
  loading?: boolean;
  disabled?: boolean;
  "aria-label"?: string;
}

// ---- overlays ----

export interface DialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  title: string;
  size?: 480 | 640 | 760 | 1060;
  footer: ReactNode;
  initialFocus?: "primary" | "cancel" | undefined;
  danger?: boolean;
  children?: ReactNode;
}
export interface DangerConfirmProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  title: string;
  description: ReactNode;
  /** The name the person types to confirm. */
  confirmName: string;
  confirmLabel: string;
  confirmDisabled?: boolean;
  onConfirm(): void | Promise<void>;
}
export interface SheetProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  title: string;
  meta?: ReactNode;
  width?: 480 | 720;
  tabs?: ReactNode;
  footer?: ReactNode;
  dirty?: boolean;
  children?: ReactNode;
}
