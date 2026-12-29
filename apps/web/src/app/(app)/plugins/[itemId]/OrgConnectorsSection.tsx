"use client";

import { Button, FormSection, ItemList, type ItemListRow, LinkButton } from "@capybara-hq/design";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useComponentSwitch } from "../../../../components/ComponentSwitch";
import { FormError } from "../../../../components/form-error";
import { componentLabel } from "../../../../lib/components";
import { personalConnectors } from "../../../../lib/connectors";
import { retryOnMountOf } from "../../../../lib/query/client";
import { orgComponentsQuery } from "../../../../lib/query/components";
import { connectorQuery, connectorsQuery } from "../../../../lib/query/conversation";

function connectorStatus(
  m: { status: string; setup: string },
  mine: string | undefined,
  tco: ReturnType<typeof useTranslations<"connectors">>,
  tn: ReturnType<typeof useTranslations<"connections">>,
  t: ReturnType<typeof useTranslations<"catalog.org.detail.connectors">>,
): NonNullable<ItemListRow["status"]> {
  if (m.status === "disabled") return { label: tco("status.disabled") };
  if (m.setup === "needs_config") return { label: tco("setup.needsConfig") };
  if (mine === "connected") return { label: tn("connected") };
  if (mine === "missing") return { label: tn("missing"), tone: "accent" };
  return { label: t("available") };
}

/**
 * This organization's connectors: the connectors made from this plugin's connector templates
 * (matched by `platformTemplateId` to the template's platform component), each with its state and
 * a link to its page. A connector that needs each person's own credential shows the viewer's own
 * connection (connected or not, from its detail as the connectors page reads it); a member not
 * yet connected gets Connect, a link to the connector's page. Org admins also get a Create button on a
 * template with no connector (the connectors page's create-from-template action: the switch-on,
 * which makes it as an install would). A flush `FormSection` of the overview; nothing to show: the
 * section is left out.
 */
export function OrgConnectorsSection({
  orgId,
  itemId,
  admin,
}: {
  orgId: string;
  itemId: string;
  admin: boolean;
}) {
  const t = useTranslations("catalog.org.detail.connectors");
  const tco = useTranslations("connectors");
  const tn = useTranslations("connections");
  const locale = useLocale();
  const cq = orgComponentsQuery(orgId, { itemId });
  const components = useQuery({ ...cq, retryOnMount: retryOnMountOf(cq.queryKey) });
  const lq = connectorsQuery(orgId);
  const connectors = useQuery({ ...lq, retryOnMount: retryOnMountOf(lq.queryKey) });
  const { actionsOf, createConnectorOf, dialog, error } = useComponentSwitch({ orgId, admin });
  const templates = (components.data?.components ?? []).filter(
    (c) => c.kind === "connector_template" && c.itemId === itemId,
  );
  const ids = new Set(templates.map((c) => c.id));
  const made = (connectors.data?.connectors ?? []).filter(
    (m) => m.platformTemplateId != null && ids.has(m.platformTemplateId),
  );
  // The personal ones: their details carry the viewer's own credential status
  const personal = personalConnectors(made);
  const details = useQueries({
    queries: personal.map((a) => {
      const q = connectorQuery(orgId, a.id);
      return { ...q, retryOnMount: retryOnMountOf(q.queryKey) };
    }),
  });
  const credentialOf = new Map(
    details.flatMap((d) =>
      d.data === undefined ? [] : [[d.data.id, d.data.credential.status] as const],
    ),
  );
  const rows = templates.flatMap((c): ItemListRow[] => {
    const own = made.filter((m) => m.platformTemplateId === c.id);
    if (own.length > 0) {
      return own.map((m) => {
        const href = `/connectors/${encodeURIComponent(m.id)}`;
        const usable = m.status !== "disabled" && m.setup !== "needs_config";
        const mine = usable ? credentialOf.get(m.id) : undefined;
        return {
          id: m.id,
          mark: { text: m.name, image: m.icon ?? null },
          title: m.name,
          href,
          status: connectorStatus(m, mine, tco, tn, t),
          // Connecting happens on the connector's page (its connect flow and credential sheet)
          ...(mine === "missing" && {
            actions: <LinkButton href={href}>{tn("oauthConnect")}</LinkButton>,
          }),
        };
      });
    }
    // No connector yet: an org admin creates it (on: the create action; off: the switch-on)
    const create = createConnectorOf(c) ?? actionsOf(c).find((a) => a.id === "enable");
    if (create?.onSelect === undefined) return [];
    const name = componentLabel(c, locale);
    return [
      {
        id: `template:${c.id}`,
        mark: { text: name, image: c.icon ?? null },
        title: name,
        meta: t("noConnector"),
        actions: (
          <Button loading={create.loading === true} onClick={create.onSelect}>
            {t("create")}
          </Button>
        ),
      },
    ];
  });
  if (rows.length === 0 && error === undefined) return null;
  return (
    <FormSection id="plugin-connectors" title={t("title")} flush>
      {error !== undefined && <FormError message={error.message} extra={error.extra} />}
      <ItemList label={t("title")} inset="flush" rows={rows} />
      {dialog}
    </FormSection>
  );
}
