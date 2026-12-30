import { act } from "@testing-library/react";
import { vi } from "vitest";

/**
 * Whether media query `q` matches a window `width` px wide (min-/max-width, `not all and`,
 * `(not (…))`). Other features (pointer, hover, orientation, ...) are ignored.
 */
const matchesAt = (q: string, width: number) => {
  const plain = (s: string) => {
    const features = [...s.matchAll(/(\(not\s+)?\((min|max)-width:\s*(\d+)px\)/g)];
    return (
      features.length > 0 &&
      features.every(([, negated, k, n]) => {
        const hit = k === "min" ? width >= Number(n) : width <= Number(n);
        return negated ? !hit : hit;
      })
    );
  };
  return q
    .split(",")
    .map((s) => s.trim())
    .some((part) => {
      const neg = /^not\s+all\s+and\s+/.exec(part);
      return neg ? !plain(part.slice(neg[0].length)) : plain(part);
    });
};

/**
 * Stubs `window.matchMedia` for a window `width` px wide; the returned `setWidth` changes the width
 * and fires every subscribed `change` listener, as a real window resize does.
 */
export function stubWindowWidth(width: number) {
  let current = width;
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (q: string) => ({
    get matches() {
      return matchesAt(q, current);
    },
    media: q,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  }));
  return {
    setWidth(next: number) {
      current = next;
      act(() => {
        for (const fn of [...listeners]) fn();
      });
    },
  };
}

/**
 * Stubs `window.matchMedia` for a touch device (`coarse`: a coarse pointer, no fine one) or a
 * desktop (a fine pointer), `width` px wide: the pointer queries of design's `TOUCH_QUERY`, the
 * width queries as {@link stubWindowWidth}.
 */
export function stubPointer(coarse: boolean, width = 1024) {
  vi.stubGlobal("matchMedia", (q: string) => {
    const t = q.trim();
    const matches = /pointer/.test(t)
      ? t === "(any-pointer: fine)"
        ? !coarse
        : coarse
      : matchesAt(q, width);
    return { matches, media: q, addEventListener() {}, removeEventListener() {} };
  });
}

/** Stubs an IntersectionObserver that reports every observed element as in view at once. */
export function stubInView() {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private readonly cb: IntersectionObserverCallback) {}
      observe(target: Element) {
        this.cb(
          [{ target, isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
      disconnect() {}
      unobserve() {}
    },
  );
}

/** The legacy mobile shell still hands management off. A touch browser does not. */
export function stubMobileTouch(width = 1024) {
  vi.stubGlobal("capybaraShell", {
    version: 1,
    kind: "mobile",
    platform: "ios",
    capabilities: {},
    on: () => () => {},
  });
  stubPointer(true, width);
}
