import { createElement, type JSX } from "react";
import { ICON_NODES, type IconName } from "./paths";

export type IconSize = 20 | 16 | 14 | 12;

const camel = (k: string) => k.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

/**
 * A line icon from the one site-wide set (24 grid, spec §4.2.3). Decorative by
 * default (`aria-hidden`); with `label` it is an image with that accessible name.
 */
export function Icon({
  name,
  size = 16,
  label,
  part = "icon",
  strokeWidth,
  strokeDasharray,
  className,
}: {
  name: IconName;
  size?: IconSize;
  label?: string;
  /** Override or omit (`null`) the `data-part` attribute. */
  part?: string | null;
  strokeWidth?: number;
  strokeDasharray?: string;
  className?: string;
}): JSX.Element {
  return (
    <svg
      className={className ? `cb-icon ${className}` : "cb-icon"}
      {...(part === null ? {} : { "data-part": part })}
      data-icon={name}
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth ?? (size === 20 ? 1.2 : 1.5)}
      strokeDasharray={strokeDasharray}
      strokeLinecap="round"
      strokeLinejoin="round"
      focusable="false"
      role={label === undefined ? undefined : "img"}
      aria-label={label}
      aria-hidden={label === undefined ? true : undefined}
    >
      {ICON_NODES[name].map(([tag, attrs], i) =>
        createElement(tag, {
          key: i,
          ...Object.fromEntries(Object.entries(attrs).map(([k, v]) => [camel(k), v])),
        }),
      )}
    </svg>
  );
}
