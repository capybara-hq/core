"use client";

import { useState } from "react";

// A separately implemented, interactive counterpart of the static test reference.
// A fixed button and a hidden sibling exercise the catalog's real coordinate system.
export function PageProbe() {
  const [sent, setSent] = useState(false);
  return (
    <>
      <aside
        data-part="sidebar"
        style={{ width: 272, height: "100%", background: "var(--cb-panel)" }}
      >
        <header data-part="title-bar">会话</header>
      </aside>
      <span data-part="optional" hidden>
        Hidden in React
      </span>
      <section data-part="panel">
        <button
          data-part="send"
          type="button"
          style={{
            position: "fixed",
            bottom: 16,
            right: 16,
            width: 80,
            height: 44,
            border: 0,
            borderRadius: 8,
            font: "inherit",
            background: "var(--cb-ink)",
            color: "var(--cb-bg)",
          }}
          onClick={() => setSent(true)}
        >
          {sent ? "已发送" : "发送"}
        </button>
      </section>
    </>
  );
}
