"use client";

import { FormSection, Stack, Text, TextLink } from "@capybara-hq/design";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import type { AdminExtension } from "../../lib/admin-extensions";
import { type CapabilityGroup, sectionIdOf } from "../../lib/capability-sections";
import type { JsonSchema } from "../../lib/json-schema";
import type { RenderedSetupGuide } from "../../lib/setup-guides";
import type { DeploymentConfigParts } from "../ExtensionDeploymentConfig";
import { SetupGuideSection } from "../SetupGuideSection";

/**
 * The frame every capability section shares (multi-capability extension pages spec §1): what a
 * section knows, its `FormSection` head, its fields, its setup guides and its "where it is used"
 * links, in that order (plugin package and extension spec §3). The panels
 * (`capability-panels.tsx`) and the generic section (`ExtensionCapabilitySection.tsx`) draw with it.
 */

/** What a capability section knows about its extension and the page it sits on. */
export interface CapabilityContext {
  extension: AdminExtension;
  group: CapabilityGroup;
  /** Every section of the tab (a copy spanning several sections says so). */
  groups: readonly CapabilityGroup[];
  /** The deployment config form schema (the `capability` hints); null without config. */
  schema: JsonSchema | null;
  /** The extension's display name. */
  label: string;
  drainSeconds: number;
  /** The super admin's current org (what a change invalidates there; 新建连接 goes there). (english-comments-ok: zh UI label) */
  orgId: string | null;
  /** The plugin's 组织 tab, where every org's directory row lives; null without one. (english-comments-ok: zh UI label) */
  orgsHref: string | null;
  /**
   * The platform setup guides that name this capability (their `capability`, #1509): drawn after
   * the fields, before the links. None in a Sheet.
   */
  guides?: readonly RenderedSetupGuide[];
}

/** A section's parts, as its panel arranges them. */
export interface CapabilityParts extends CapabilityContext {
  /** The section's own fields: the notice, the form and its save (null without fields). */
  config: DeploymentConfigParts;
  /** The section's head: its title and the sentence of what it does and who owns it. */
  title: string;
  description: string;
}

/** The section's frame: a `FormSection` with the capability's head (spec §1). */
export function CapabilityFrame({
  parts,
  marks,
  children,
}: {
  parts: Pick<CapabilityParts, "group" | "title" | "description">;
  marks?: ReactNode;
  children: ReactNode;
}) {
  return (
    <FormSection
      id={sectionIdOf(parts.group.id)}
      title={parts.title}
      description={parts.description}
      {...(marks !== undefined && marks !== null && { marks })}
    >
      <Stack gap={16}>{children}</Stack>
    </FormSection>
  );
}

/** The section's fields: the notice, the form and its save under it. */
export function CapabilityFields({ config }: { config: DeploymentConfigParts }) {
  if (config.form === null) return null;
  return (
    <Stack gap={16}>
      {config.notice}
      {config.form}
      {config.save !== null && (
        <Stack direction="row" gap={8}>
          {config.save}
        </Stack>
      )}
    </Stack>
  );
}

/**
 * The setup guides of one capability, after its fields (#1509): each guide's document (its own
 * title, steps and live check rows run against the saved deployment config).
 */
export function CapabilityGuides({
  guides,
  extension,
}: {
  guides: readonly RenderedSetupGuide[] | undefined;
  /** The extension the guides belong to (their checks run against its deployment config). */
  extension: string;
}) {
  if (guides === undefined || guides.length === 0) return null;
  return (
    <>
      {guides.map((g) => (
        <SetupGuideSection
          key={g.id}
          guide={{ itemId: g.itemId, guideId: g.id, version: g.version }}
          query={{}}
          deployment={extension}
        />
      ))}
    </>
  );
}

/** "Where it is used": a muted sentence, then its links (spec §1). */
export function UsedIn({
  text,
  links,
}: {
  text?: string;
  links: { label: string; href: string }[];
}) {
  if (text === undefined && links.length === 0) return null;
  return (
    <Stack gap={4}>
      {text !== undefined && (
        <Text variant="prose" tone="muted">
          {text}
        </Text>
      )}
      {links.length > 0 && (
        <Stack direction="row" gap={16} wrap>
          {links.map((l) => (
            <Text key={l.href}>
              <TextLink href={l.href}>{l.label}</TextLink>
            </Text>
          ))}
        </Stack>
      )}
    </Stack>
  );
}

/**
 * The tab's leave guard over its sections: each section reports its unsaved edits by id; the
 * page hears whether any section has some. Returns a stable reporter.
 */
export function useDirtySections(
  onDirty: ((dirty: boolean) => void) | undefined,
): (sectionId: string, dirty: boolean) => void {
  const dirty = useRef(new Set<string>());
  const [any, setAny] = useState(false);
  useEffect(() => onDirty?.(any), [any, onDirty]);
  return useCallback((sectionId: string, d: boolean) => {
    if (d) dirty.current.add(sectionId);
    else dirty.current.delete(sectionId);
    setAny(dirty.current.size > 0);
  }, []);
}
