import { describe, expect, it } from "vitest";
import {
  hasNextPage,
  isPagedFiltered,
  pagedArgsOf,
  pagedSearchOf,
  pagedUrlOf,
} from "../src/lib/paged-url";

// A paged table's state in the address (table pagination spec §2.5).
const blank = { actor: "", action: "" };

describe("pagedUrlOf", () => {
  it("reads the page, size, snapshot and filters; defaults for what is missing", () => {
    expect(pagedUrlOf(new URLSearchParams(""), blank)).toEqual({
      page: 1,
      size: 20,
      filters: { actor: "", action: "" },
    });
    expect(
      pagedUrlOf(new URLSearchParams("page=3&size=50&asOf=e9&actor=a1&other=x"), blank),
    ).toEqual({ page: 3, size: 50, asOf: "e9", filters: { actor: "a1", action: "" } });
  });

  it("reads server props too (the first of a repeated param)", () => {
    expect(pagedUrlOf({ page: ["2", "5"], action: "org.create" }, blank)).toEqual({
      page: 2,
      size: 20,
      filters: { actor: "", action: "org.create" },
    });
  });

  it("falls back on a page or size it cannot read", () => {
    for (const page of ["0", "-1", "x", "1.5", "9999999"])
      expect(pagedUrlOf(new URLSearchParams({ page }), blank).page).toBe(1);
    for (const size of ["10", "30", "x", "200"])
      expect(pagedUrlOf(new URLSearchParams({ size }), blank).size).toBe(20);
    expect(pagedUrlOf(new URLSearchParams({ size: "100" }), blank).size).toBe(100);
  });

  it("caps a value's length", () => {
    expect(pagedUrlOf({ actor: "a".repeat(500) }, blank).filters.actor).toHaveLength(200);
  });
});

describe("pagedSearchOf", () => {
  it("leaves the defaults out", () => {
    expect(pagedSearchOf({ page: 1, size: 20, filters: blank })).toBe("");
    expect(
      pagedSearchOf({ page: 3, size: 50, asOf: "e9", filters: { actor: "a1", action: "" } }),
    ).toBe("?page=3&size=50&asOf=e9&actor=a1");
  });

  it("keeps the address's other params and replaces its paging and filters", () => {
    const current = new URLSearchParams("tab=x&page=4&asOf=old&action=old.one");
    expect(
      pagedSearchOf({ page: 1, size: 20, filters: { actor: "a1", action: "" } }, current),
    ).toBe("?tab=x&actor=a1");
  });

  it("reads back what it wrote", () => {
    const u = { page: 7, size: 100 as const, asOf: "k", filters: { actor: "", action: "x y" } };
    expect(pagedUrlOf(new URLSearchParams(pagedSearchOf(u)), blank)).toEqual(u);
  });
});

describe("helpers", () => {
  it("pagedArgsOf carries the snapshot only when the state has one", () => {
    expect(pagedArgsOf({ page: 1, size: 20, filters: blank })).toEqual({
      page: 1,
      size: 20,
      filters: blank,
    });
    expect(pagedArgsOf({ page: 1, size: 20, asOf: "k", filters: blank }, 4)).toEqual({
      page: 4,
      size: 20,
      asOf: "k",
      filters: blank,
    });
  });

  it("hasNextPage and isPagedFiltered", () => {
    expect(hasNextPage(1, 20, 21)).toBe(true);
    expect(hasNextPage(2, 20, 40)).toBe(false);
    expect(hasNextPage(1, 20, 0)).toBe(false);
    // a capped total: the kernel reads pages up to the cap
    expect(hasNextPage(499, 20, 10_000)).toBe(true);
    expect(hasNextPage(500, 20, 10_000)).toBe(false);
    expect(isPagedFiltered(blank)).toBe(false);
    expect(isPagedFiltered({ ...blank, actor: "a" })).toBe(true);
  });
});
