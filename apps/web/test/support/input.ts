import type { UserEvent } from "@testing-library/user-event";

/**
 * Enters `text` into `field` the way a paste does: a click to focus it, then one input event with
 * the whole text. `user.type` sends one input event per character, and in a page-level test each
 * of them re-renders the whole page; a few fields of text then cost most of a test's CPU, which
 * parallel load stretches past the 5 s deadline (issues #1569, #1582).
 *
 * Keep `user.type` where the keystrokes themselves are under test (search as you type, key
 * handling, a field that reacts per character) and for date and time inputs.
 */
export async function enter(user: UserEvent, field: Element, text: string): Promise<void> {
  await user.click(field);
  await user.paste(text);
}
