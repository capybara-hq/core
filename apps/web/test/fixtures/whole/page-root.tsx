"use client";

import type { ReactNode } from "react";
import { RefHydrating } from "../../../src/dev/catalog/ref-block";

// The whole-page catalog owns the viewport and resets the legacy body typography.
export function WholePageRoot({ id, children }: { id: string; children: ReactNode }) {
  return (
    <main style={{ background: "var(--cb-sidebar)" }}>
      <section
        data-ref-block={id}
        style={{
          width: "100vw",
          height: "100dvh",
          color: "var(--cb-ink)",
          font: '400 13px/20px -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", "Noto Sans SC", sans-serif',
          fontKerning: "auto",
          fontVariantNumeric: "normal",
          WebkitFontSmoothing: "antialiased",
        }}
      >
        {children}
        <RefHydrating readyTestId="whole-page-ready" />
      </section>
    </main>
  );
}
