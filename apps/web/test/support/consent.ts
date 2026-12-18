/** The one merged consent checkbox of a plugin review (zh and en): "I have reviewed … and grant: …". */
export const CONSENT = /^(I have reviewed|I grant:|我已查看|我授予：)/;

import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/** Opens the update review's collapsed "contents and dependencies" details. */
export async function openUpdateDetails(): Promise<void> {
  await userEvent.setup().click(
    await screen.findByRole("button", {
      name: /Details: contents and dependencies|详情：内容和依赖/,
    }),
  );
}
