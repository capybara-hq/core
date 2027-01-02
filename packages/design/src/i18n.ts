import { processEn } from "./conversation/process-copy";
import { enCore } from "./i18n/en-core";
import { enFeatures } from "./i18n/en-features";
import { enWorkspace } from "./i18n/en-workspace";
import { zhCore } from "./i18n/zh-core";
import { zhFeatures } from "./i18n/zh-features";
import { zhWorkspace } from "./i18n/zh-workspace";
import { navigationEnglish } from "./navigation-en";

export type Locale = "zh" | "en";

const zh = {
  ...zhCore,
  ...zhFeatures,
  ...zhWorkspace,
};

export type DesignKey = keyof typeof zh;

const en: Record<DesignKey, string> = {
  ...processEn,
  ...navigationEnglish,
  ...enCore,
  ...enFeatures,
  ...enWorkspace,
};

export const messages: Record<Locale, Record<DesignKey, string>> = { zh, en };
