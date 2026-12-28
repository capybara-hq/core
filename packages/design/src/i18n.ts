import { processEn } from "./conversation/process-copy";
import { enCore } from "./i18n/en-core";
import { enFeatures } from "./i18n/en-features";
import { zhCore } from "./i18n/zh-core";
import { zhFeatures } from "./i18n/zh-features";
import { navigationEnglish } from "./navigation-en";

export type Locale = "zh" | "en";

const zh = {
  ...zhCore,
  ...zhFeatures,
};

export type DesignKey = keyof typeof zh;

const en: Record<DesignKey, string> = {
  ...processEn,
  ...navigationEnglish,
  ...enCore,
  ...enFeatures,
};

export const messages: Record<Locale, Record<DesignKey, string>> = { zh, en };
