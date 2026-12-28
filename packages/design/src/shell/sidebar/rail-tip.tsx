import type { ReactElement } from "react";
import { Tooltip } from "../../display/tooltip";
import { SIZES } from "../../tokens";

/** A rail control with its label in a Tooltip to the right, past the rail's edge. */
export function RailTip({
  label,
  open,
  children,
}: {
  label: string;
  open?: boolean | undefined;
  children: ReactElement;
}) {
  return (
    // Beside the rail: past its edge by space.1 (the item is inset by space.2).
    <Tooltip content={label} side="right" sideOffset={SIZES.space[3]} {...(open ? { open } : {})}>
      {children}
    </Tooltip>
  );
}
