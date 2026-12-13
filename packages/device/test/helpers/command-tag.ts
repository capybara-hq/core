import { randomUUID } from "node:crypto";
import { deviceExecTag } from "@capybara-hq/plugin-sdk";

const tags = new Map<string, string>();

/** Use the same valid tag for a test command, including retries. Fixture clocks start at 1. */
export function commandTag(label: string): string {
  let tag = tags.get(label);
  if (!tag) {
    tag = deviceExecTag(1, randomUUID());
    tags.set(label, tag);
  }
  return tag;
}
