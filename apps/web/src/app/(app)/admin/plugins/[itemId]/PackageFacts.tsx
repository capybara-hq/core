import { Card, DateTime, KeyValue } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useOrigin } from "../../../../../components/CatalogParts";
import { useScopeLabel } from "../../../../../components/PluginsHead";
import { licenseOf } from "../../../../../components/plugin-contents/from-manifest";
import { LicenseFact } from "../../../../../components/plugin-contents/PluginContents";
import {
  type CatalogItemDetail,
  type CatalogItemVersion,
  ownerOrgOf,
} from "../../../../../lib/catalog";

export function PackageFacts({
  item,
  latest,
  release,
  source,
}: {
  item: CatalogItemDetail["item"];
  latest: CatalogItemVersion | undefined;
  release: CatalogItemVersion | undefined;
  source: string;
}) {
  const t = useTranslations("catalog.admin");
  const tc = useTranslations("adminComponents");
  const origin = useOrigin();
  const scopeLabel = useScopeLabel();
  const owner = ownerOrgOf(item);
  const license = licenseOf(release);
  return (
    <Card title={t("detail.packageInfo")}>
      <KeyValue
        variant="facts"
        columns={2}
        rows={[
          { k: t("detail.fields.publisher"), v: item.publisher || "—" },
          {
            k: t("detail.fields.owner"),
            v: owner === null ? tc("owner.platform") : t("detail.ownerValue", { org: owner.name }),
          },
          { k: t("detail.fields.scope"), v: scopeLabel(item) },
          { k: t("detail.fields.orgs"), v: String(item.enabledOrgs) },
          { k: t("detail.fields.package"), mono: true, v: item.packageName ?? "—" },
          { k: t("detail.fields.source"), v: source },
          ...(latest?.sourceDetail
            ? [{ k: t("detail.fields.origin"), v: origin(latest.sourceDetail) }]
            : []),
          { k: t("detail.fields.updated"), v: <DateTime value={item.updatedAt} /> },
          ...(license !== undefined
            ? [
                {
                  k: t("review.facts.license"),
                  v: <LicenseFact license={license} />,
                },
              ]
            : []),
        ]}
      />
    </Card>
  );
}
