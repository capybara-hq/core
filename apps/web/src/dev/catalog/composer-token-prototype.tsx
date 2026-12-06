"use client";

import {
  applyTheme,
  Button,
  ComposerBox,
  type ComposerSegment,
  type ComposerTokenData,
  InlineToken,
  Stack,
  Text,
  UserBubble,
  useDesignLocale,
} from "@capybara-hq/design";
import { useState } from "react";

const COPY = {
  en: {
    title: "Composer tokens",
    light: "Light",
    dark: "Dark",
    current: "Current",
    soft: "Soft fill",
    outline: "Outline only",
    sentence: "In a sentence",
    alone: "Tokens only",
    selection: "Selected token and initial fallback",
    sent: "Sent message",
    model: "Model",
    draft: ["Compare ", " and ", " using ", " and ", "."],
  },
  zh: {
    title: "输入框内联标记",
    light: "浅色",
    dark: "深色",
    current: "现有样式",
    soft: "浅底描边",
    outline: "仅描边",
    sentence: "句中的标记",
    alone: "连续标记",
    selection: "选中标记与首字母占位",
    sent: "已发送消息",
    model: "模型",
    draft: ["用 ", " 和 ", " 对照 ", " 与 ", "。"],
  },
} as const;

const APPEARANCES = ["current", "soft", "outline"] as const;
type Appearance = (typeof APPEARANCES)[number];
type Copy = (typeof COPY)[keyof typeof COPY];

const MARKS = "/dev/ui/proto-token-assets";
const BITBUCKET: ComposerTokenData = {
  kind: "connector",
  id: "bitbucket",
  label: "Bitbucket",
  icon: { src: `${MARKS}/bitbucket.svg` },
};
const SLACK: ComposerTokenData = {
  kind: "connector",
  id: "slack",
  label: "Slack",
  icon: { src: `${MARKS}/slack.svg` },
};
const FILE: ComposerTokenData = { kind: "file", id: "report", label: "Release notes.pdf" };
const PROJECT_FILE: ComposerTokenData = {
  kind: "projectFile",
  id: "checklist",
  label: "docs/release/checklist.md",
};
const TOKENS = [BITBUCKET, SLACK, FILE, PROJECT_FILE];
const INITIAL: ComposerTokenData = { kind: "connector", id: "linear", label: "Linear" };

function sentence([first, second, third, fourth, end]: Copy["draft"]): ComposerSegment[] {
  return [first, BITBUCKET, second, SLACK, third, FILE, fourth, PROJECT_FILE, end];
}

const noop = () => {};

function Draft({
  label,
  initial,
  model,
}: {
  label: string;
  initial: ComposerSegment[];
  model: string;
}) {
  const [segments, setSegments] = useState(initial);
  return (
    <Stack gap={4}>
      <Text variant="small" tone="muted">
        {label}
      </Text>
      <ComposerBox
        segments={segments}
        onChange={setSegments}
        onSubmit={noop}
        placeholder={label}
        onAttach={noop}
        pickers={{
          model: {
            label: model,
            value: "GPT-5.1",
            groups: [{ items: [{ id: "gpt-5.1", label: "GPT-5.1", checked: true }] }],
            onPick: noop,
          },
        }}
        send={{ mode: "send", onClick: noop }}
      />
    </Stack>
  );
}

function Sample({ appearance, copy }: { appearance: Appearance; copy: Copy }) {
  const draft = sentence(copy.draft);
  return (
    <section data-composer-token-prototype-appearance={appearance} aria-label={copy[appearance]}>
      <Stack gap={16}>
        <Text variant="h2">{copy[appearance]}</Text>
        <Draft label={copy.sentence} initial={draft} model={copy.model} />
        <Draft label={copy.alone} initial={TOKENS} model={copy.model} />
        <Stack gap={4}>
          <Text variant="small" tone="muted">
            {copy.selection}
          </Text>
          <Stack direction="row" gap={4} wrap>
            <InlineToken token={SLACK} selected />
            <InlineToken token={INITIAL} />
          </Stack>
        </Stack>
        <Stack gap={4}>
          <Text variant="small" tone="muted">
            {copy.sent}
          </Text>
          <UserBubble segments={draft} />
        </Stack>
      </Stack>
    </section>
  );
}

export function ComposerTokenPrototypeCatalog() {
  const copy = COPY[useDesignLocale()];
  return (
    <main data-composer-token-prototype>
      <Stack gap={24}>
        <Stack direction="row" gap={8} align="center" justify="between" wrap>
          <Text variant="h1">{copy.title}</Text>
          <Stack direction="row" gap={4}>
            <Button density="dense" onClick={() => applyTheme("light")}>
              {copy.light}
            </Button>
            <Button density="dense" onClick={() => applyTheme("dark")}>
              {copy.dark}
            </Button>
          </Stack>
        </Stack>
        <div data-composer-token-prototype-grid>
          {APPEARANCES.map((appearance) => (
            <Sample key={appearance} appearance={appearance} copy={copy} />
          ))}
        </div>
      </Stack>
    </main>
  );
}
