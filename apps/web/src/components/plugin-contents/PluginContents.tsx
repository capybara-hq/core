"use client";

import {
  Badge,
  Button,
  Callout,
  CodeBlock,
  Dialog,
  DisclosureLink,
  EmptyState,
  ExpandableProse,
  KeyValue,
  Stack,
  Text,
  versionLabel,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { hasHiddenCharacters, type PermissionsMismatch, shortCommit } from "../../lib/catalog";
import {
  ComponentSection,
  HiddenCharactersWarning,
  TranslationReportView,
  useOrigin,
} from "../CatalogParts";
import {
  type Audience,
  type ContentsLicense,
  firstSentence,
  type PluginContentsModel,
  type Stage,
} from "./model";
import {
  AgentRows,
  DependencyLines,
  ExtensionBlock,
  SkillRows,
  TemplateRows,
  ThemeRows,
} from "./rows";

export type { Audience, Stage } from "./model";

function isDetailEmpty(model: PluginContentsModel, mismatch: PermissionsMismatch): boolean {
  if (model.extension || model.translation || mismatch !== null) return false;
  if (Object.keys(model.notices ?? {}).length > 0) return false;
  return [model.skills, model.templates, model.agents, model.themes, model.dependencies].every(
    (rows) => rows.length === 0,
  );
}

function formatVersionChip(
  stage: Stage,
  head: PluginContentsModel["head"],
  t: ReturnType<typeof useTranslations<"catalog.admin.review">>,
): string {
  if (stage === "enable" || stage === "detail") return versionLabel(head.version);
  if (head.fromVersion != null) {
    return t("versionChange", {
      from: versionLabel(head.fromVersion),
      to: versionLabel(head.version),
    });
  }
  if (head.keep === true) return t("action.keep", { version: versionLabel(head.version) });
  return t("action.install", { version: versionLabel(head.version) });
}

function renderBuildFact(
  build: NonNullable<PluginContentsModel["facts"]["build"]>,
  t: ReturnType<typeof useTranslations<"catalog.admin.review">>,
): ReactNode {
  if ("notChecked" in build) {
    return build.pinOnly
      ? t("facts.provenancePinOnly")
      : t("facts.provenanceNotChecked", { reason: build.notChecked });
  }
  return (
    <Stack direction="row" gap={8} align="center">
      <Text truncate>{`${build.repository}@${shortCommit(build.commit)}`}</Text>
      <Text variant="small" tone="muted">
        {t(build.verified ? "verified" : "unverified")}
      </Text>
    </Stack>
  );
}

function buildFactRows(
  detail: boolean,
  platform: boolean,
  facts: PluginContentsModel["facts"],
  origin: ReturnType<typeof useOrigin>,
  t: ReturnType<typeof useTranslations<"catalog.admin.review">>,
): { k: string; v: ReactNode }[] {
  if (detail) return [];
  const rows: { k: string; v: ReactNode }[] = [];
  if (facts.publisher !== undefined) rows.push({ k: t("facts.publisher"), v: facts.publisher });
  if (!platform) return rows;
  if (facts.origin !== undefined) {
    rows.push({
      k: t("facts.origin"),
      v: (
        <Stack direction="row" gap={8} align="center">
          {facts.origin.chip !== undefined && <Badge>{facts.origin.chip}</Badge>}
          <Text truncate>
            {facts.origin.detail !== undefined ? origin(facts.origin.detail) : facts.origin.text}
          </Text>
        </Stack>
      ),
    });
  }
  if (facts.repository !== undefined) {
    rows.push({
      k: t("facts.repository"),
      v: t("facts.repositoryValue", { repository: facts.repository }),
    });
  }
  if (facts.build !== undefined) {
    rows.push({ k: t("build"), v: renderBuildFact(facts.build, t) });
  }
  if (facts.license !== undefined) {
    rows.push({ k: t("facts.license"), v: <LicenseFact license={facts.license} /> });
  }
  return rows;
}

function PluginNoticesCallout({
  notices,
}: {
  notices: NonNullable<PluginContentsModel["notices"]>;
}) {
  const t = useTranslations("catalog.admin.review");
  if (notices.buildVersion === undefined && notices.provenanceMismatch !== true) return null;
  return (
    <Callout tone="warn">
      <Stack gap={4}>
        {notices.buildVersion !== undefined && (
          <span>
            {t("buildVersion", {
              version: versionLabel(notices.buildVersion.version),
              pluginVersion: versionLabel(notices.buildVersion.pluginVersion),
            })}
          </span>
        )}
        {notices.provenanceMismatch === true && <span>{t("provenanceMismatch")}</span>}
      </Stack>
    </Callout>
  );
}

function PluginMismatchCallout({ mismatch }: { mismatch: NonNullable<PermissionsMismatch> }) {
  const t = useTranslations("catalog.admin.review");
  return (
    <Callout tone="warn">
      <Stack gap={4}>
        <Text tone="warn">{t("mismatch")}</Text>
        {mismatch.missing.length > 0 && (
          <Text variant="small" tone="warn">
            {t("mismatchMissing", { keys: mismatch.missing.join(", ") })}
          </Text>
        )}
        {mismatch.extra.length > 0 && (
          <Text variant="small" tone="muted">
            {t("mismatchExtra", { keys: mismatch.extra.join(", ") })}
          </Text>
        )}
      </Stack>
    </Callout>
  );
}

function PluginComponentSections({ model, stage }: { model: PluginContentsModel; stage: Stage }) {
  const tc = useTranslations("catalog.components");
  const dependenciesTitle = stage === "enable" ? tc("dependenciesWith") : tc("dependencies");
  return (
    <>
      {model.extension !== undefined && (
        <ComponentSection title={tc("extension")} count={1}>
          <ExtensionBlock extension={model.extension} stage={stage} />
        </ComponentSection>
      )}
      {model.skills.length > 0 && (
        <ComponentSection title={tc("skills")} count={model.skills.length}>
          <SkillRows rows={model.skills} />
        </ComponentSection>
      )}
      {model.templates.length > 0 && (
        <ComponentSection title={tc("templates")} count={model.templates.length}>
          <TemplateRows rows={model.templates} />
        </ComponentSection>
      )}
      {model.agents.length > 0 && (
        <ComponentSection title={tc("agentTemplates")} count={model.agents.length}>
          <AgentRows rows={model.agents} />
        </ComponentSection>
      )}
      {model.themes.length > 0 && (
        <ComponentSection title={tc("themes")} count={model.themes.length}>
          <ThemeRows rows={model.themes} />
        </ComponentSection>
      )}
      {model.dependencies.length > 0 && (
        <ComponentSection title={dependenciesTitle} count={model.dependencies.length}>
          <DependencyLines rows={model.dependencies} stage={stage} />
        </ComponentSection>
      )}
    </>
  );
}

/**
 * A plugin package's contents, the one view behind the platform's install and update, an org's
 * upload and enable and both plugin pages (plugin contents spec): the head (name, a version chip
 * by stage, one sensitive total, the description's first sentence with a "full description"
 * toggle), the facts (publisher; on the platform also source, build and license, whose "full
 * text" opens a Dialog), a marketplace permission mismatch, the Claude Code translation summary
 * whenever the model has one (only the package adapters set it, so an org sees it on its own
 * upload, an org's own new version included, and never on a catalog read), then the sections that
 * hold something (extension, skills, connector templates, agent templates, themes, dependencies);
 * reviews and enablement summarize missing kinds. Each row draws its change mark and trailing
 * slot. At `detail` (a page of its own) the head, the description and the facts are the page's.
 */
export function PluginContents({
  model,
  audience,
  stage,
  mismatch = null,
  detailEmpty,
}: {
  model: PluginContentsModel;
  audience: Audience;
  stage: Stage;
  /** A marketplace import's permission summary that differs from the package. */
  mismatch?: PermissionsMismatch;
  /** The org also reads scoped components. Only show its empty message after that read succeeds. */
  detailEmpty?: ReactNode;
}) {
  const t = useTranslations("catalog.admin.review");
  const tt = useTranslations("catalog.admin.review.translation");
  const tc = useTranslations("catalog.components");
  const meta = useTranslations("catalog.admin.meta.components");
  const origin = useOrigin();
  const locale = useLocale();
  const platform = audience === "platform";
  const { head, facts, extension: ext } = model;
  // A page of its own (the plugin pages, `detail`) has its page header and facts: the head, the
  // description and the facts are left to it
  const detail = stage === "detail";
  if (detail && isDetailEmpty(model, mismatch)) {
    return platform ? <EmptyState text={meta("none")} /> : detailEmpty;
  }
  const description = detail ? "" : model.description.trim();
  const versionChip = formatVersionChip(stage, head, t);
  const factRows = buildFactRows(detail, platform, facts, origin, t);
  const notices = platform ? (model.notices ?? {}) : {};
  // The sections that hold nothing are not drawn: one closing line names them (themes only show
  // when a plugin has some, so they are not named)
  const emptyKinds = [
    ...(ext === undefined ? [tc("extension")] : []),
    ...(model.skills.length === 0 ? [tc("skills")] : []),
    ...(model.templates.length === 0 ? [tc("templates")] : []),
    ...(model.agents.length === 0 ? [tc("agentTemplates")] : []),
    ...(model.dependencies.length === 0 ? [tc("dependencies")] : []),
  ].map((k) => k.toLocaleLowerCase(locale));
  return (
    <Stack gap={16}>
      {/* in the detail stage the head has neither part: no empty item that still takes a gap */}
      {(!detail || description !== "") && (
        <Stack gap={8}>
          {!detail && (
            <Stack direction="row" gap={8} align="center" wrap>
              <Text variant="h3">{head.name}</Text>
              <Badge>{versionChip}</Badge>
              {head.claudeCode === true && <Badge>{tt("formatClaude")}</Badge>}
              {head.sensitive > 0 && (
                <Badge tone="warn">{t("sensitiveCount", { n: head.sensitive })}</Badge>
              )}
            </Stack>
          )}
          {description !== "" && (
            <ExpandableProse
              summary={firstSentence(description)}
              text={description}
              moreLabel={t("fullDescription")}
              lessLabel={t("collapse")}
            />
          )}
        </Stack>
      )}
      <PluginNoticesCallout notices={notices} />
      {factRows.length > 0 && <KeyValue rows={factRows} keyWidth="10ch" />}
      {notices.claudeManifestIgnored === true && (
        <Text variant="small" tone="muted">
          {tt("claudeManifestIgnored")}
        </Text>
      )}
      {/* A warn Callout: the tinted bar on the import page, the warn line in the org's upload
          Dialog (it reads the box it sits in, spec §6.19) */}
      {mismatch !== null && <PluginMismatchCallout mismatch={mismatch} />}
      {model.translation !== undefined && <TranslationReportView report={model.translation} />}
      <PluginComponentSections model={model} stage={stage} />
      {!detail && emptyKinds.length > 0 && (
        <Text variant="small" tone="muted">
          {t("noneOf", {
            // "No skills or agent templates." in English; zh joins them with "and"
            kinds: new Intl.ListFormat(locale, {
              style: "long",
              type: locale === "zh" ? "conjunction" : "disjunction",
            }).format(emptyKinds),
          })}
        </Text>
      )}
    </Stack>
  );
}

/**
 * The license fact: the license's name, then a "full text" link opening a Dialog with the text
 * (a long license never stretches the page); a license too large to keep says so; a name alone
 * without a text.
 */
export function LicenseFact({ license }: { license: ContentsLicense }) {
  const t = useTranslations("catalog.admin.review");
  const tt = useTranslations("catalog.admin.review.translation");
  const [open, setOpen] = useState(false);
  const text = license.text;
  let detail: ReactNode = null;
  if (text !== undefined) {
    detail = (
      <>
        <DisclosureLink onSelect={() => setOpen(true)}>{t("licenseText")}</DisclosureLink>
        <Dialog
          open={open}
          onOpenChange={setOpen}
          title={tt("license")}
          size={760}
          footer={<Button onClick={() => setOpen(false)}>{t("close")}</Button>}
        >
          <Stack gap={8}>
            <HiddenCharactersWarning texts={[text]} />
            <CodeBlock text={text} />
          </Stack>
        </Dialog>
      </>
    );
  } else if (license.truncated === true) {
    detail = (
      <Text variant="small" tone="muted">
        {tt("licenseTruncated")}
      </Text>
    );
  }
  return (
    <Stack direction="row" gap={8} align="center" wrap>
      <Text>{license.name}</Text>
      {text !== undefined && hasHiddenCharacters(text) && (
        <Badge tone="warn">{t("hiddenCharacters")}</Badge>
      )}
      {detail}
    </Stack>
  );
}
