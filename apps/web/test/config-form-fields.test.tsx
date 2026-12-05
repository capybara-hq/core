import { DesignProvider, ToastProvider } from "@capybara-hq/design";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { ConfigForm } from "../src/components/config-form/ConfigForm";
import { deploymentBody } from "../src/components/config-form/deployment";
import { buildTree } from "../src/components/config-form/model";
import { SLACK_SCHEMA } from "./support/slack-extension";

afterEach(cleanup);

const VALUE = {
  apiUrl: "https://slack.com/api",
  openidUrl: "https://slack.com/openid",
  clientId: "c1",
  directory: { teamId: "T1", interval: 60 },
};

function draw(fields?: readonly string[]) {
  const onChange = vi.fn();
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <DesignProvider locale="en">
        <ToastProvider>
          <ConfigForm
            schema={SLACK_SCHEMA}
            value={VALUE}
            {...(fields !== undefined && { fields })}
            onChange={onChange}
          />
        </ToastProvider>
      </DesignProvider>
    </NextIntlClientProvider>,
  );
  return onChange;
}

describe("ConfigForm fields (one capability section)", () => {
  it("draws only the listed top-level fields", () => {
    draw(["directory"]);
    expect(screen.getByLabelText("teamId")).toBeTruthy();
    expect(screen.getByLabelText("interval")).toBeTruthy();
    expect(screen.queryByLabelText("apiUrl")).toBeNull();
    expect(screen.queryByLabelText("clientId")).toBeNull();
    expect(screen.queryByLabelText(/^clientSecret/)).toBeNull();
  });

  it("the reported value keeps the other keys as they opened; a save sends only the edited path", async () => {
    const onChange = draw(["directory"]);
    const team = screen.getByLabelText("teamId") as HTMLInputElement;
    const user = userEvent.setup();
    await user.clear(team);
    await user.type(team, "T2");
    const [value] = onChange.mock.calls.at(-1) as [Record<string, unknown>];
    expect(value).toMatchObject({
      apiUrl: VALUE.apiUrl,
      clientId: VALUE.clientId,
      directory: { teamId: "T2", interval: 60 },
    });
  });

  it("a section's PUT body carries only its own field paths", () => {
    const fields = [
      {
        path: "apiUrl",
        secret: false,
        hot: false,
        source: "db",
        readonly: false,
        value: VALUE.apiUrl,
      },
      { path: "clientId", secret: false, hot: false, source: "db", readonly: false, value: "c1" },
      {
        path: "directory.teamId",
        secret: false,
        hot: false,
        source: "db",
        readonly: false,
        value: "T1",
      },
    ];
    const view = {
      plugin: "slack",
      version: "1.0.0",
      configurable: true as const,
      schema: SLACK_SCHEMA,
      fields,
      valid: true,
      validated: true,
      issues: [],
    };
    const next = { ...VALUE, clientId: "c2", directory: { teamId: "T2", interval: 60 } };
    const tree = buildTree(SLACK_SCHEMA, "en");
    const body = deploymentBody(view as never, tree, VALUE, next, [], ["directory"]);
    expect(Object.keys(body.values)).toEqual(["directory.teamId"]);
  });
});
