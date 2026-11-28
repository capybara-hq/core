import { AvatarStack, type AvatarStackItem } from "@capybara-hq/design";
import type { ReactNode } from "react";
import { RefBlock } from "./ref-block";

// AvatarStack (spec §6.71): the blocks have the same ids and boxes as
// docs/design/reference/src/avatar-stack.html.

const FOUR: AvatarStackItem[] = [
  { kind: "person", name: "Grant" },
  { kind: "person", name: "林岚" },
  { kind: "agent", name: "构建助手", avatar: { kind: "preset", id: "capybara" } },
  { kind: "agent", name: "评审员", avatar: { kind: "preset", id: "owl" } },
];

/** Four shown, then three more (past max 4 the rest fold into +3). */
const SEVEN: AvatarStackItem[] = [
  ...FOUR,
  { kind: "person", name: "周牧" },
  { kind: "agent", name: "测试员", avatar: { kind: "preset", id: "fox" } },
  { kind: "person", name: "陈一" },
];

function avatarStackBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="avatar-stack-default" width={640} pad>
        <AvatarStack items={FOUR} />
      </RefBlock>
      <RefBlock id="avatar-stack-overflow" width={640} pad>
        <AvatarStack items={SEVEN} />
      </RefBlock>
      <RefBlock id="avatar-stack-sizes" width={640} pad>
        <AvatarStack items={SEVEN.slice(0, 6)} size={24} />
      </RefBlock>
    </>
  );
}

export const AVATAR_STACK_BLOCKS = {
  "avatar-stack": avatarStackBlocks,
} as const;
