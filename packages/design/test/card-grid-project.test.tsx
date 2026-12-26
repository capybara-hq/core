import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CardGrid, DesignProvider, ObjectCard } from "../src/index";
import { css, parseCss } from "./css-rules";

// ObjectCard's project card (spec §6.34 "Progress and members", maintainer decision 2026-11-29):
// the key as the mark, the progress line, the members' AvatarStack, and the phone row's trailing
// attention chips and whole state.

afterEach(cleanup);

function project() {
  return render(
    <DesignProvider locale="zh">
      <CardGrid label="项目">
        <ObjectCard
          avatar={{ text: "ACC" }}
          title="验收工作台"
          href="#acc"
          chips={[{ label: "所有者" }, { label: "待我确认 2", tone: "warn" }]}
          progress={{ done: 18, total: 31 }}
          members={[
            { kind: "person", name: "Grant" },
            { kind: "agent", name: "构建助手", avatar: { kind: "preset", id: "capybara" } },
          ]}
          meta={["需求 3", "任务 6"]}
        />
        <ObjectCard avatar={{ text: "LONGKEY" }} title="长代号" progress={{ done: 3, total: 0 }} />
      </CardGrid>
    </DesignProvider>,
  );
}

describe("ObjectCard project card", () => {
  it("draws a short code whole as the mark, at most four characters", () => {
    const { container } = project();
    const marks = [...container.querySelectorAll<HTMLElement>('[data-part="object-card-avatar"]')];
    expect(marks.map((m) => [m.dataset.kind, m.textContent])).toEqual([
      ["text", "ACC"],
      ["text", "LONG"],
    ]);
    expect(marks[0]?.getAttribute("aria-hidden")).toBe("true");
  });

  it("draws the progress bar and the mono done/total, named as one image", () => {
    const { container } = project();
    const line = screen.getByRole("img", { name: "已完成 18/31" });
    expect(line.dataset.part).toBe("object-card-progress");
    const fill = line.querySelector<HTMLElement>('[data-part="object-card-progress-bar"] > span');
    expect(fill?.style.width).toBe("58.1%");
    expect(line.textContent).toBe("18/31");
    // total 0 draws an empty bar, never past full
    const empty = container.querySelectorAll<HTMLElement>(
      '[data-part="object-card-progress-bar"] > span',
    )[1];
    expect(empty?.style.width).toBe("0%");
  });

  it("puts the members' AvatarStack 24 at the foot's start, the meta after it", () => {
    const { container } = project();
    const foot = container.querySelector('[data-part="object-card-foot"]');
    const first = foot?.firstElementChild as HTMLElement;
    expect(first.dataset.part).toBe("object-card-members");
    expect(first.querySelector<HTMLElement>('[data-part="avatar-stack"]')?.dataset.size).toBe("24");
    expect(first.nextElementSibling?.getAttribute("data-part")).toBe("object-card-meta");
    expect(foot?.previousElementSibling?.getAttribute("data-part")).toBe("object-card-progress");
  });
});

describe("project cards at compact widths", () => {
  const rules = parseCss(css("card-grid.css"));
  const at = (selector: string) =>
    Object.assign(
      {},
      ...rules
        .filter(
          (r) =>
            r.at === "not all and (min-width: 600px)" && r.selector.split(", ").includes(selector),
        )
        .map((r) => r.decls),
    );

  it("preserves chips, progress and members", () => {
    for (const part of ["chips", "progress", "members"]) {
      const selector = `.cb-object-card-${part}`;
      expect(rules.some((r) => r.selector === selector && r.at === null)).toBe(true);
      expect(at(selector).display).not.toBe("none");
    }
  });
  it("bounds long state labels to leave room for the name", () => {
    expect(
      rules.find((r) => r.selector === ".cb-object-card-state" && r.at === null)?.decls,
    ).toMatchObject({ "max-width": "50%", "text-overflow": "ellipsis" });
    expect(at(".cb-object-card-state")["max-width"]).toBeUndefined();
  });
});
