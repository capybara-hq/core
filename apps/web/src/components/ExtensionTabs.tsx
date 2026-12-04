"use client";

import { useTranslations } from "next-intl";
import type { Capability } from "../lib/extension-capabilities";

/** A capability's chip text (`extensions.capability.<id>`; an unknown point shows its name). */
export function useCapabilityLabel(): (c: Capability) => string {
  const t = useTranslations("extensions.capability");
  return (c) => (c.startsWith("point:") ? c.slice("point:".length) : t(c));
}
