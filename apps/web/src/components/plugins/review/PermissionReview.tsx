"use client";

import {
  Badge,
  Callout,
  Card,
  Checkbox,
  CodeBlock,
  ContentSection,
  Disclosure,
  ItemList,
  ItemListItem,
  KeyValue,
  Stack,
  Subsection,
  Text,
  TextLink,
  versionLabel,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useId, useState } from "react";
import {
  type ExtensionPermissionReview,
  type ForcingReason,
  type FullAccessAcknowledgement,
  familyMessageKey,
  ISOLATION_GUIDANCE,
  ISOLATION_HOST_CHECK,
  type PermissionReviewRow,
  PRIVATE_ENDPOINT_FAMILY,
  type PrivateEndpointReview,
  type PurposeGroup,
  permissionReviewModel,
  permissionUpgradeDiff,
  type RealmRow,
  type ReviewPlacement,
  type ReviewRealm,
  type RevisionPermissionReview,
  type RiskTier,
  shortKey,
} from "../../../lib/permission-review";

const TOOLS_FAMILY = "permissions.tools";
const SILENT_TOOLS_FAMILY = "permissions.tools.silent";

/** Keep this decision independent of realm checkboxes and scoped to the displayed hash. */
export function usePlatformCredentialConsent(
  review: RevisionPermissionReview | undefined,
  realms: FullAccessAcknowledgement | undefined,
) {
  const t = useTranslations("catalog.admin.permissionReview");
  const [accepted, setAccepted] = useState<string>();
  const keys =
    review?.display.rows
      .filter((row) => row.platformCredential && row.change !== "withdrawn")
      .map((row) => row.key) ?? [];
  if (
    !review ||
    review.blocked ||
    !keys.length ||
    (review.consent && review.consent.kind !== "review")
  )
    return { pending: false, control: null, ack: realms };
  const checked = accepted === review.hash;
  return {
    pending: !checked,
    control: (
      <Checkbox
        label={t("platformConsent")}
        checked={checked}
        onChange={(value) => setAccepted(value ? review.hash : undefined)}
      />
    ),
    ack:
      checked && (!review.acknowledge.length || realms)
        ? { reviewHash: review.hash, realms: realms?.realms ?? [], platformCredentialKeys: keys }
        : undefined,
  };
}

type ReviewProps = {
  platformConsent?: ReactNode;
  review: RevisionPermissionReview;
  /** The live placement (the confirm page); without it the review display's own modes. */
  placement?: ReviewPlacement | undefined;
  /** The host's isolation state now (the confirm page). */
  isolation?: ExtensionPermissionReview["isolation"] | undefined;
  version?: string | undefined;
  clientFiles?: { path: string; size: number }[] | undefined;
  /** The private endpoint aliases as the deployment configures them (#1536). */
  privateEndpoints?: PrivateEndpointReview | undefined;
  /** The plugin the aliases must list (the config key to set names it). */
  plugin?: string | undefined;
  restoreActions?: { keys: string[]; content: ReactNode } | undefined;
};

/** One part of the review: a titled block the frame draws as a card or as a section. */
interface ReviewPart {
  id: string;
  title: string;
  body: ReactNode;
}

/**
 * A revision's permission review (option A, spec 2026-12-05-permission-confirm-option-a): one
 * column by risk. Where it runs (each realm and why), the changes since the last approval, the
 * permissions to read (full access, custodian, sensitive: grouped by family and purpose, open),
 * the other permissions (standard and informational folded with their counts), then the source.
 * The acknowledgement is not here: the page puts it into its ActionRow (`consent`), beside the
 * button it unlocks. On a page each part is a card; inside a box (the update dialog) use
 * {@link PermissionReviewSections}, the same parts as headed sections.
 */
export function PermissionReview(props: ReviewProps) {
  const { blocked, parts } = usePermissionReviewParts(props);
  return (
    <Stack gap={16}>
      {blocked}
      {parts.map((part) =>
        // the changes since the last approval stay a section on the page ground, as before
        part.id === "changes" ? (
          <ContentSection key={part.id} title={part.title}>
            {part.body}
          </ContentSection>
        ) : (
          <Card key={part.id} title={part.title}>
            {part.body}
          </Card>
        ),
      )}
    </Stack>
  );
}

/** {@link PermissionReview} inside a box (a Dialog): the same parts under h3 headings. */
export function PermissionReviewSections(props: ReviewProps) {
  const { blocked, parts } = usePermissionReviewParts(props);
  return (
    <Stack gap={16}>
      {blocked}
      {parts.map((part) => (
        <Stack key={part.id} gap={8}>
          <Text variant="h3">{part.title}</Text>
          {part.body}
        </Stack>
      ))}
    </Stack>
  );
}

/** The review's parts, built once for both frames from the one view model. */
function usePermissionReviewParts({
  platformConsent,
  review,
  placement,
  isolation,
  version,
  clientFiles,
  privateEndpoints,
  plugin,
  restoreActions,
}: ReviewProps): { blocked: ReactNode; parts: ReviewPart[] } {
  const t = useTranslations("catalog.admin.permissionReview");
  const zh = useLocale().startsWith("zh");
  const { display } = review;
  const model = permissionReviewModel(review, placement);
  const anchor = useId();
  const activeRows = display.rows.filter(({ change }) => change !== "withdrawn");
  const hasSilentTools = activeRows.some(({ family }) => family === SILENT_TOOLS_FAMILY);
  const toolLinks = {
    anchor,
    names: new Set(
      activeRows.filter(({ family }) => family === TOOLS_FAMILY).map(({ key }) => shortKey(key)),
    ),
  };
  const diff = permissionUpgradeDiff(display);
  const purpose = (row: Pick<PermissionReviewRow, "zh" | "en">) => (zh ? row.zh : row.en);
  const familyLabel = (family: string | null) =>
    family === null
      ? t("family.unknown")
      : t.has(`family.${familyMessageKey(family)}`)
        ? t(`family.${familyMessageKey(family)}`)
        : family;
  const tierTitle = (tier: RiskTier) => t(`risk.${tier.risk}`);
  const clientBytes = (clientFiles ?? []).reduce((n, f) => n + f.size, 0);

  const blocked =
    review.blocked !== undefined ? (
      <Callout tone="fail">
        <Stack gap={4}>
          {display.missingPurposes.length > 0 && (
            <Text variant="prose">
              {t("missingPurposes", { count: display.missingPurposes.length })}
            </Text>
          )}
          {display.unknownKeys.length > 0 && (
            <Text variant="prose">{t("unknownKeys", { count: display.unknownKeys.length })}</Text>
          )}
        </Stack>
      </Callout>
    ) : null;

  const parts: ReviewPart[] = [
    {
      id: "placement",
      title: t("placementTitle"),
      body: (
        <ItemList label={t("placementTitle")}>
          {model.realms.map((row) => (
            <RealmItem key={row.realm} row={row} isolation={isolation} familyLabel={familyLabel} />
          ))}
        </ItemList>
      ),
    },
  ];
  const platform = display.rows.filter((row) => row.platformCredential);
  if (platform.length)
    parts.push({
      id: "platform-credentials",
      title: t("platformTitle"),
      body: (
        <Stack gap={8}>
          {platform.map((row) => (
            <Callout key={row.key} tone="warn">
              {purpose(row)}
            </Callout>
          ))}
          {platformConsent}
        </Stack>
      ),
    });
  if (diff || restoreActions) {
    const withdrawn =
      diff?.withdrawn.filter(({ key }) => !restoreActions?.keys.includes(key)) ?? [];
    parts.push({
      id: "changes",
      title: t("changes"),
      body: (
        <Stack gap={8}>
          {restoreActions?.content}
          {diff && (
            <>
              {diff.broadened.length > 0 && <Text variant="h3">{t("broadened")}</Text>}
              {diff.broadened.map((row) => (
                <Text key={row.key} variant="prose">
                  {purpose(row)}
                </Text>
              ))}
              {diff.publisherChanged && <Callout tone="warn">{t("publisherChanged")}</Callout>}
              {diff.scopeWidened && (
                <Callout tone="warn">
                  {t("scopeWidened", { scope: t(`scope.${display.approvalScope.mode}`) })}
                </Callout>
              )}
              {diff.changed.length > 0 && <Text variant="h3">{t("purposeChanged")}</Text>}
              {diff.changed.map((row) => (
                <Text key={row.key} variant="prose">
                  {purpose(row)}
                </Text>
              ))}
              {withdrawn.length > 0 && <Text variant="h3">{t("withdrawn")}</Text>}
              {withdrawn.map((row) => (
                <Text key={row.key} variant="prose">
                  {purpose(row)}
                </Text>
              ))}
              {diff.removed.length > 0 && <Text variant="h3">{t("removed")}</Text>}
              {diff.removed.map((key) => (
                <Text key={key} variant="small" pre>
                  {key}
                </Text>
              ))}
              {restoreActions === undefined &&
                diff.broadened.length === 0 &&
                !diff.publisherChanged &&
                !diff.scopeWidened &&
                diff.changed.length === 0 &&
                diff.withdrawn.length === 0 &&
                diff.removed.length === 0 && (
                  <Text variant="prose" tone="muted">
                    {t("unchanged")}
                  </Text>
                )}
            </>
          )}
        </Stack>
      ),
    });
  }
  const undeclared = privateEndpoints?.undeclared ?? [];
  if (model.attention.length > 0 || undeclared.length > 0) {
    parts.push({
      id: "attention",
      title: t("attentionTitle"),
      body: (
        <Stack gap={16}>
          {/* The kernel refuses requests through an undeclared alias. The review can still be confirmed. */}
          {undeclared.map((e) => (
            <Callout key={e.alias} tone="warn">
              {t("privateEndpoint.undeclared", { alias: e.alias, origin: e.origin })}
            </Callout>
          ))}
          {model.attention.map((tier) => (
            <Subsection key={tier.risk} title={tierTitle(tier)} count={tier.count}>
              <GroupList
                label={tierTitle(tier)}
                groups={tier.groups}
                familyLabel={familyLabel}
                zh={zh}
                privateEndpoints={privateEndpoints}
                toolLinks={toolLinks}
                plugin={plugin}
              />
            </Subsection>
          ))}
        </Stack>
      ),
    });
  }
  if (model.quiet.length > 0) {
    parts.push({
      id: "other",
      title: model.attention.length > 0 ? t("otherTitle") : t("permissionsTitle"),
      body: (
        <Stack gap={8}>
          {model.quiet.map((tier) => {
            const label = tierTitle(tier);
            const list = (
              <GroupList
                label={label}
                groups={tier.groups}
                familyLabel={familyLabel}
                zh={zh}
                toolLinks={toolLinks}
              />
            );
            if (hasSilentTools && tier.groups.some(({ family }) => family === TOOLS_FAMILY)) {
              return (
                <Subsection key={tier.risk} title={label} count={tier.count}>
                  {list}
                </Subsection>
              );
            }
            return (
              <Disclosure
                key={tier.risk}
                defaultOpen={model.attention.length === 0}
                summary={t("tierSummary", {
                  tier: label,
                  count: tier.count,
                  purposes: tier.purposes,
                })}
              >
                {list}
              </Disclosure>
            );
          })}
        </Stack>
      ),
    });
  }
  parts.push({
    id: "source",
    title: t("sourceTitle"),
    body: (
      <KeyValue
        keyWidth="10ch"
        rows={[
          { k: t("publisherKey"), v: t(`publisher.${display.publisher.evidence}`) },
          { k: t("scopeKey"), v: t(`scope.${display.approvalScope.mode}`) },
          ...(clientFiles !== undefined && clientFiles.length > 0
            ? [
                {
                  k: t("clientKey"),
                  v: t("clientValue", {
                    files: clientFiles.length,
                    kb: Math.max(1, Math.round(clientBytes / 1024)),
                  }),
                },
              ]
            : []),
          ...(version !== undefined ? [{ k: t("versionKey"), v: versionLabel(version) }] : []),
        ]}
      />
    ),
  });
  return { blocked, parts };
}

/**
 * The one acknowledgement sentence naming every realm a review needs acknowledged
 * ("I acknowledge full access to the server and the browser."), for the ActionRow `consent`.
 */
export function useAcknowledgeLabel(): ((realms: readonly ReviewRealm[]) => string) & {
  /** The realms as a list in the UI language ("the server and the browser"). */
  realms(realms: readonly ReviewRealm[]): string;
} {
  const t = useTranslations("catalog.admin.permissionReview");
  const locale = useLocale();
  const list = (realms: readonly ReviewRealm[]) =>
    new Intl.ListFormat(locale, { type: "conjunction" }).format(
      realms.map((realm) => t(`realmAck.${realm}`)),
    );
  return Object.assign(
    (realms: readonly ReviewRealm[]) => t("acknowledgeAll", { realms: list(realms) }),
    { realms: list },
  );
}

function RealmItem({
  row,
  isolation,
  familyLabel,
}: {
  row: RealmRow;
  isolation: ExtensionPermissionReview["isolation"] | undefined;
  familyLabel: (family: string | null) => string;
}) {
  const t = useTranslations("catalog.admin.permissionReview");
  const full = row.placement === "full-access";
  const host = row.reasons.some((r) => r.kind === "host");
  const reasons = row.reasons.filter((r) => r.kind !== "host");
  return (
    <ItemListItem
      title={t(`realmName.${row.realm}`)}
      marks={
        full ? (
          <Badge tone="warn">{t("risk.fullAccess")}</Badge>
        ) : row.placement === "isolated" ? (
          <Badge>{t("isolatedMark")}</Badge>
        ) : row.placement === "unavailable" ? (
          <Badge tone="fail">{t("unavailableMark")}</Badge>
        ) : undefined
      }
    >
      <Stack gap={4}>
        <Text variant="prose">{t(`placement.${row.realm}.${row.placement}`)}</Text>
        {full && (
          <Text variant="prose" tone="muted">
            {reasons.length > 0
              ? t(`realmWhy.${row.realm}`)
              : t(`realmWarning.${row.realm satisfies ReviewRealm}`)}
          </Text>
        )}
        {reasons.map((reason) => (
          <Text key={reasonKey(reason)} variant="small">
            {reasonText(reason, t, familyLabel)}
          </Text>
        ))}
        {full && row.realm === "server" && isolation === "available" && !host && (
          <Text variant="prose" tone="muted">
            {t("hostAvailableInProcess")}
          </Text>
        )}
        {host && (
          <Stack gap={8}>
            <Callout tone="warn" action={{ label: t("hostGuidance"), href: ISOLATION_GUIDANCE }}>
              {t("hostNoIsolation")}
            </Callout>
            <CodeBlock text={ISOLATION_HOST_CHECK} language="sh" copyable />
          </Stack>
        )}
      </Stack>
    </ItemListItem>
  );
}

const reasonKey = (reason: ForcingReason) =>
  reason.kind === "family"
    ? `family:${reason.family}`
    : reason.kind === "provider"
      ? `provider:${reason.point}`
      : reason.kind;

function reasonText(
  reason: ForcingReason,
  t: ReturnType<typeof useTranslations<"catalog.admin.permissionReview">>,
  familyLabel: (family: string | null) => string,
): string {
  switch (reason.kind) {
    case "family":
      return reason.count > 1
        ? t("reason.familyCount", { family: familyLabel(reason.family), count: reason.count })
        : familyLabel(reason.family);
    case "provider":
      return t("reason.provider", { point: reason.point });
    case "config":
      return t("reason.config");
    case "identity":
      return t("reason.identity");
    case "host":
      return t("hostNoIsolation");
  }
}

function GroupList({
  label,
  groups,
  familyLabel,
  zh,
  privateEndpoints,
  plugin,
  toolLinks,
}: {
  label: string;
  groups: PurposeGroup[];
  familyLabel: (family: string | null) => string;
  zh: boolean;
  toolLinks: { anchor: string; names: ReadonlySet<string> };
  privateEndpoints?: PrivateEndpointReview | undefined;
  plugin?: string | undefined;
}) {
  const t = useTranslations("catalog.admin.permissionReview");
  return (
    <ItemList label={label} inset="flush">
      {groups.map((group) => (
        <ItemListItem
          key={`${group.family}:${group.zh}:${group.en}`}
          title={familyLabel(group.family)}
          code={t("entries", { count: group.keys.length })}
        >
          <Stack gap={4}>
            <Text variant="prose">{zh ? group.zh : group.en}</Text>
            {group.family === SILENT_TOOLS_FAMILY ? (
              <Text variant="prose" tone="muted">
                {t("silentToolReason")}
              </Text>
            ) : !zh && group.reason ? (
              <Text variant="prose" tone="muted">
                {group.reason}
              </Text>
            ) : null}
            {group.family === PRIVATE_ENDPOINT_FAMILY && privateEndpoints !== undefined ? (
              <PrivateEndpointLines
                aliases={group.keys}
                review={privateEndpoints}
                plugin={plugin}
              />
            ) : (
              <Stack direction="row" gap={8} wrap>
                {group.keys.map((key) => {
                  const id = `${toolLinks.anchor}-tool-${key}`;
                  if (group.family === SILENT_TOOLS_FAMILY && toolLinks.names.has(key)) {
                    return (
                      <TextLink key={key} href={`#${id}`}>
                        {key}
                      </TextLink>
                    );
                  }
                  const text = (
                    <Text key={key} variant="small" tone="faint" pre>
                      {key}
                    </Text>
                  );
                  return group.family === TOOLS_FAMILY ? (
                    <span key={key} id={id}>
                      {text}
                    </span>
                  ) : (
                    text
                  );
                })}
              </Stack>
            )}
          </Stack>
        </ItemListItem>
      ))}
    </ItemList>
  );
}

/**
 * Each declared private endpoint alias with the origin this deployment configures for the plugin,
 * or how to configure it (#1536). The origin is deployment config: the approval does not bind it.
 */
function PrivateEndpointLines({
  aliases,
  review,
  plugin,
}: {
  aliases: string[];
  review: PrivateEndpointReview;
  plugin: string | undefined;
}) {
  const t = useTranslations("catalog.admin.permissionReview.privateEndpoint");
  const originOf = (alias: string) =>
    review.declared.find((d) => d.alias === alias)?.origin ?? null;
  const missing = aliases.filter((alias) => originOf(alias) === null);
  return (
    <Stack gap={4}>
      {aliases.map((alias) => {
        const origin = originOf(alias);
        return origin !== null ? (
          <Text key={alias} variant="small">
            {t("configured", { alias, origin })}
          </Text>
        ) : (
          <Text key={alias} variant="small" tone="warn">
            {t("notConfigured", { alias })}
          </Text>
        );
      })}
      {/* how to configure, once per list: the per-alias rows stay one line each */}
      {missing.length > 0 && (
        <Text variant="prose" tone="muted" pre>
          {t("configKey", { example: missing[0] ?? "", plugin: plugin ?? "" })}
        </Text>
      )}
      <Text variant="prose" tone="muted">
        {t("originNote")}
      </Text>
    </Stack>
  );
}
