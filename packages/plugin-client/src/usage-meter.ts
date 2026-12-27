import type { ReactNode } from "react";

export interface UsageMeterProps {
  /** Render a compact ring with non-interactive details on hover, focus or tap. Include the percentage in label. */
  ringDetails?: ReactNode;
  /** Opt in for remaining quota. Inclusive cutoffs default to 20 and 5 percent. */
  remaining?: boolean | { warning?: number; danger?: number };
  label: string;
  pct: number;
}
