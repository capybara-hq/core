import { useDesignLink } from "@capybara-hq/design";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DesignRoot } from "../src/components/design-root";
import { Link } from "../src/i18n/navigation";

vi.mock("next/navigation", () => import("./support/navigation"));
vi.mock("next/link", () => ({
  default: ({ href, prefetch }: { href: string; prefetch?: boolean }) => (
    <a href={href} data-prefetch={prefetch === false ? "off" : "auto"}>
      {href}
    </a>
  ),
  useLinkStatus: () => ({ pending: false }),
}));

afterEach(cleanup);

function ExtensionLinks() {
  const RowLink = useDesignLink();
  return (
    <>
      <Link href="/admin/plugins">Plugins</Link>
      {["anthropic", "example"].map((name) => (
        <RowLink key={name} href={`/admin/plugins/extensions/${name}`}>
          {name}
        </RowLink>
      ))}
    </>
  );
}

it("keeps visible navigation and extension rows from prefetching SSR metadata per link", () => {
  render(
    <DesignRoot locale="en">
      <ExtensionLinks />
    </DesignRoot>,
  );
  expect(screen.getAllByRole("link").map((link) => link.dataset.prefetch)).toEqual([
    "off",
    "off",
    "off",
  ]);
});
