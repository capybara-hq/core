import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { Icon } from "../icons/icon";
import { useDesignLink } from "../provider";
import { guardActivation } from "./activation";
import { type Density, useDensity } from "./density";

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "default" | "ghost" | "danger" | "danger-solid";
  /** The density step (spec §2.5); defaults to the surrounding `DensityContext`. */
  density?: Density;
  loading?: boolean;
  shortcut?: string;
  /** The `data-part` the size tables measure (default `button` / `icon-button`). */
  part?: string;
  ref?: Ref<HTMLButtonElement>;
};

export function Button({
  variant = "default",
  density,
  loading,
  shortcut,
  disabled,
  type = "button",
  part = "button",
  children,
  ...rest
}: ButtonProps) {
  const step = useDensity(density);
  return (
    <button
      // before the caller's props: a part naming the control too ("button composer.send") wins
      data-cap-part={variant === "primary" ? "button button.primary" : "button"}
      {...rest}
      onKeyDownCapture={(event) => {
        guardActivation(event);
        if (!event.isPropagationStopped()) rest.onKeyDownCapture?.(event);
      }}
      type={type}
      className={rest.className ? `cb-btn ${rest.className}` : "cb-btn"}
      data-part={part}
      data-variant={variant}
      data-density={step}
      // As a Menu / Popover trigger, Radix passes data-state (open / closed); keep it.
      data-state={loading ? "loading" : (rest as { "data-state"?: string })["data-state"]}
      disabled={disabled || loading}
      aria-busy={loading ? true : undefined}
    >
      {loading ? (
        <span className="cb-btn-spin" aria-hidden="true">
          <Icon name="spinner" size={14} />
        </span>
      ) : null}
      <span className="cb-btn-body">
        {children}
        {shortcut ? <span className="cb-btn-shortcut">{shortcut}</span> : null}
      </span>
    </button>
  );
}

export type LinkButtonProps = {
  href: string;
  /** The navigating variants (spec §6.1); default `default`. */
  variant?: "primary" | "secondary" | "default";
  density?: Density;
  /** A keyboard hint after the label, as on {@link Button}. */
  shortcut?: string;
  /** Out of the tab order (`-1`) where a roving container holds the tab stop (CardGrid). */
  tabIndex?: number;
  /** What the action is about (an ObjectCard's name), read after the label. */
  "aria-describedby"?: string;
  /**
   * The accessible name when the visible label repeats across a list (one "Configure" per row):
   * it names the row's object too.
   */
  "aria-label"?: string;
  children: ReactNode;
};

/**
 * A button that navigates (spec §6.1): a link through the DesignProvider's `link`, drawn as the
 * Button of its variant and density, never in the browser's link colors.
 */
export function LinkButton({
  href,
  variant = "default",
  density,
  shortcut,
  tabIndex,
  "aria-describedby": describedBy,
  "aria-label": label,
  children,
}: LinkButtonProps) {
  const Link = useDesignLink();
  const step = useDensity(density);
  return (
    <Link
      href={href}
      className={`cb-btn cb-btn-link cb-btn-link-${variant}`}
      data-part="button"
      data-cap-part={variant === "primary" ? "button button.primary" : "button"}
      data-variant={variant}
      data-density={step}
      {...(tabIndex !== undefined ? { tabIndex } : {})}
      {...(describedBy !== undefined ? { "aria-describedby": describedBy } : {})}
      {...(label !== undefined ? { "aria-label": label } : {})}
    >
      <span className="cb-btn-body">
        {children}
        {shortcut ? <span className="cb-btn-shortcut">{shortcut}</span> : null}
      </span>
    </Link>
  );
}

export function IconButton({
  label,
  icon,
  density,
  variant = "ghost",
  type = "button",
  part = "icon-button",
  ...rest
}: { label: string; icon: ReactNode; density?: Density } & Omit<
  ButtonProps,
  "density" | "shortcut" | "loading" | "children"
>) {
  const step = useDensity(density);
  return (
    <button
      // before the caller's props: a part naming the control too ("button composer.send") wins
      data-cap-part={variant === "primary" ? "button button.primary" : "button"}
      {...rest}
      onKeyDownCapture={(event) => {
        guardActivation(event);
        if (!event.isPropagationStopped()) rest.onKeyDownCapture?.(event);
      }}
      type={type}
      className={rest.className ? `cb-btn cb-icon-btn ${rest.className}` : "cb-btn cb-icon-btn"}
      data-part={part}
      data-variant={variant}
      data-density={step}
      aria-label={label}
      title={rest.title ?? label}
    >
      {icon}
    </button>
  );
}
