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

/** The platform-credential rows a review asks the super admin to consent to (none when blocked). */
function platformCredentialKeysOf(review: RevisionPermissionReview | undefined): string[] {
  if (!review || review.blocked || (review.consent && review.consent.kind !== "review")) return [];
  return review.display.rows
    .filter((row) => row.platformCredential && row.change !== "withdrawn")
    .map((row) => row.key);
}

/**
 * The platform-credential decision, scoped to the displayed review hash. By itself it draws its
 * own checkbox; with `accepted` (the one merged consent, {@link useReviewConsent}) it draws
 * nothing and follows that checkbox.
 */
export function usePlatformCredentialConsent(
  review: RevisionPermissionReview | undefined,
  realms: FullAccessAcknowledgement | undefined,
  accepted?: boolean,
) {
  const t = useTranslations("catalog.admin.permissionReview");
  const [own, setOwn] = useState<string>();
  const keys = platformCredentialKeysOf(review);
  if (!review || !keys.length) return { pending: false, control: null, ack: realms };
  const checked = accepted ?? own === review.hash;
  return {
    pending: !checked,
    control:
      accepted === undefined ? (
        <Checkbox
          label={t("platformConsent")}
          checked={checked}
          onChange={(value) => setOwn(value ? review.hash : undefined)}
        />
      ) : null,
    ack:
      checked && (!review.acknowledge.length || realms)
        ? { reviewHash: review.hash, realms: realms?.realms ?? [], platformCredentialKeys: keys }
        : undefined,
  };
}

/**
 * The one consent of a review, drawn beside the confirm button: a single checkbox that names
 * everything it covers (the sensitive items and migration warnings read, each full-access realm
 * granted, the platform credentials), where the kernel still receives each distinct
 * acknowledgement it requires. Nothing is sent until it is checked, and it is bound to the
 * displayed review (a changed review, or `opts.key`, unchecks it).
 */
export function useReviewConsent(
  review: RevisionPermissionReview | undefined,
  opts: { sensitive: boolean; key?: string | undefined; disabled?: boolean },
) {
  const t = useTranslations("catalog.admin.permissionReview");
  const locale = useLocale();
  const [given, setGiven] = useState<string>();
  const key = opts.key ?? review?.hash;
  const checked = key !== undefined && given === key;
  const realms: ReviewRealm[] = review && !review.blocked ? review.acknowledge : [];
  const credentials = platformCredentialKeysOf(review).length > 0;
  const required = opts.sensitive || realms.length > 0 || credentials;
  const realmAck: FullAccessAcknowledgement | undefined =
    checked && review && realms.length > 0 ? { reviewHash: review.hash, realms } : undefined;
  const platform = usePlatformCredentialConsent(review, realmAck, checked);
  const items = [
    ...realms.map((realm) => t(`consentRealm.${realm}`)),
    ...(credentials ? [t("consentPlatform")] : []),
  ];
  const label = t("consent", {
    reviewed: opts.sensitive ? "yes" : "no",
    grants: items.length > 0 ? "some" : "none",
    items: new Intl.ListFormat(locale, { type: "conjunction" }).format(items),
  });
  return {
    required,
    checked,
    /** The platform consent's result: what the kernel receives (undefined until checked). */
    ack: platform.ack,
    /** What the consent grants, one line each (full access per realm, platform credentials). */
    grants: items,
    /** Whether it also covers having read the sensitive items and migration warnings. */
    reviewed: opts.sensitive,
    /** True while a required consent is not given. */
    pending: required && !checked,
    /** The ActionRow `consent` entry (undefined when nothing needs consent). */
    item: required
      ? {
          label,
          checked,
          disabled: opts.disabled === true,
          onChange: (value: boolean) => setGiven(value && key !== undefined ? key : undefined),
        }
      : undefined,
    reset: () => setGiven(undefined),
  };
}

type ReviewProps = {
  platformConsent?: ReactNode;
  review: RevisionPermissionReview;
  /** The live placement (the confirm page); without it the review display's own modes. */
  placement?: ReviewPlacement | undefined;
  serverPlacementUnverified?: boolean;
  /** The host's isolation state now (the confirm page). */
  isolation?: ExtensionPermissionReview["isolation"] | undefined;
  version?: string | undefined;
  clientFiles?: { path: string; size: number }[] | undefined;
  /** The private endpoint aliases as the deployment configures them (#1536). */
  privateEndpoints?: PrivateEndpointReview | undefined;
  /** The plugin identified in the source facts and private endpoint configuration keys. */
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

function ReviewSourceFacts({
  review: { display },
  clientFiles,
  version,
  plugin,
}: Pick<ReviewProps, "review" | "clientFiles" | "version" | "plugin">) {
  const t = useTranslations("catalog.admin.permissionReview");
  const zh = useLocale().startsWith("zh");
  const clientBytes = (clientFiles ?? []).reduce((n, f) => n + f.size, 0);
  return (
    <KeyValue
      wrap
      keyWidth={zh ? "10ch" : "12ch"}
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
        ...(plugin !== undefined ? [{ k: t("pluginKey"), v: plugin, mono: true }] : []),
        ...(version !== undefined ? [{ k: t("versionKey"), v: versionLabel(version) }] : []),
      ]}
    />
  );
}

/** The review's parts, built once for both frames from the one view model. */
function usePermissionReviewParts({
  platformConsent,
  review,
  placement,
  serverPlacementUnverified,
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
  const familyLabel = (family: string | null) => {
    if (family === null) return t("family.unknown");
    const msgKey = `family.${familyMessageKey(family)}`;
    return t.has(msgKey) ? t(msgKey) : family;
  };
  const tierTitle = (tier: RiskTier) => t(`risk.${tier.risk}`);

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
          {model.realms.map((row) =>
            serverPlacementUnverified && row.realm === "server" ? (
              <ItemListItem key={row.realm} title={t("realmName.server")}>
                <Text variant="prose">{t("serverUnverified")}</Text>
              </ItemListItem>
            ) : (
              <RealmItem
                key={row.realm}
                row={row}
                isolation={isolation}
                familyLabel={familyLabel}
              />
            ),
          )}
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
      <ReviewSourceFacts
        review={review}
        clientFiles={clientFiles}
        version={version}
        plugin={plugin}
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
  let marks: ReactNode;
  if (full) marks = <Badge tone="warn">{t("risk.fullAccess")}</Badge>;
  else if (row.placement === "isolated") marks = <Badge>{t("isolatedMark")}</Badge>;
  else if (row.placement === "unavailable")
    marks = <Badge tone="fail">{t("unavailableMark")}</Badge>;
  return (
    <ItemListItem title={t(`realmName.${row.realm}`)} marks={marks}>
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

function reasonKey(reason: ForcingReason): string {
  switch (reason.kind) {
    case "family":
      return `family:${reason.family}`;
    case "provider":
      return `provider:${reason.point}`;
    case "hostService":
      return `hostService:${reason.service}`;
    default:
      return reason.kind;
  }
}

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
    case "hostService":
      return t("reason.hostService", { service: reason.service });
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
      {groups.map((group) => {
        let groupReason: ReactNode = null;
        if (group.family === SILENT_TOOLS_FAMILY) {
          groupReason = (
            <Text variant="prose" tone="muted">
              {t("silentToolReason")}
            </Text>
          );
        } else if (!zh && group.reason) {
          groupReason = (
            <Text variant="prose" tone="muted">
              {group.reason}
            </Text>
          );
        }
        return (
          <ItemListItem
            key={`${group.family}:${group.zh}:${group.en}`}
            title={familyLabel(group.family)}
            code={t("entries", { count: group.keys.length })}
          >
            <Stack gap={4}>
              <Text variant="prose">{zh ? group.zh : group.en}</Text>
              {groupReason}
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
        );
      })}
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

/**
 * The single consent area, drawn in the page's content right above the confirm button (never in
 * a collapsed section): what is being granted, the one checkbox, and why the button waits.
 */
export function ConsentArea({ consent }: { consent: ReturnType<typeof useReviewConsent> }) {
  const t = useTranslations("catalog.admin.permissionReview");
  if (consent.item === undefined) return null;
  return (
    <Callout tone="warn">
      <Stack gap={8}>
        <Text variant="h3">{t("consentTitle")}</Text>
        {consent.reviewed && (
          <Text variant="prose" icon="check">
            {t("consentReviewedLine")}
          </Text>
        )}
        {consent.grants.map((line) => (
          <Text key={line} variant="prose" icon="lock-open">
            {line}
          </Text>
        ))}
        <Checkbox {...consent.item} />
        {!consent.checked && (
          <Text variant="small" tone="muted">
            {t("consentWaiting")}
          </Text>
        )}
      </Stack>
    </Callout>
  );
}
