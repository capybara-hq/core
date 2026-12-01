"use client";

import { WizardPage } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import {
  CatalogInstallWizard,
  useCatalogInstall,
  type WizardView,
} from "../../../../components/CatalogInstallWizard";
import {
  useConnectorWizard,
  WIZARD_STEPS,
  type WizardPrefill,
} from "../../../../components/ConnectorWizard";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { NoAccess } from "../../../../components/NoAccess";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { type ConnectorKind, wizardKinds } from "../../../../lib/connectors";
import { connectorKindsQuery } from "../../../../lib/query/conversation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { useWorkspace } from "../../../../lib/query/workspace";
import NotFound from "../../not-found";

/**
 * `/connectors/install`: the install-connector wizard (WizardPage): endpoint type ->
 * endpoint and docs -> auth -> tools and default policies -> done. The type step offers only the
 * connector kinds whose extension is enabled in the org (from the query cache; with none it points
 * to Plugins).
 * `?template=<catalog item id>`: the enable page of the plugin that ships a connector template,
 * the same review as `/plugins/<id>/enable` with no input (its connectors are created as they
 * are; one that needs org input is configured afterwards with configure on the connectors page). The
 * template's item comes from the query cache (the layout prefetched it on a first load); a
 * missing one is the not-found state.
 */
export default function InstallConnectorView({
  template,
  prefill = null,
}: {
  template: string | null;
  /** Prefilled for an agent's pending connector (`?kind=&endpoint=&name=`, ruling P4-7). */
  prefill?: WizardPrefill | null;
}) {
  const ws = useWorkspace({ min: "admin", setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return template !== null ? (
    <InstallTemplate key={template} orgId={ws.orgId} itemId={template} />
  ) : (
    <InstallApp orgId={ws.orgId} prefill={prefill} />
  );
}

function InstallTemplate({ orgId, itemId }: { orgId: string; itemId: string }) {
  const read = useCatalogInstall(orgId, itemId);
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  return (
    <CatalogInstallWizard
      orgId={orgId}
      itemId={itemId}
      data={read.kind === "ready" ? read.data : null}
      frame={(v: WizardView) => (
        <WizardPage
          header={{ path: v.path, title: v.title }}
          steps={v.steps}
          current={v.current}
          actionRow={v.actionRow}
          {...(v.wizardLoading ? { loading: v.wizardLoading } : {})}
        >
          {v.body}
        </WizardPage>
      )}
    />
  );
}

function InstallApp({ orgId, prefill }: { orgId: string; prefill: WizardPrefill | null }) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("connectors");
  const read = usePageQuery(connectorKindsQuery(orgId));
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  const header = {
    path: [...scope, pw("connectors", "/connectors"), pw("install")],
    title: t("wizard.title"),
  };
  if (read.kind === "loading") {
    return (
      <WizardPage
        header={header}
        steps={WIZARD_STEPS.map((s) => t(`wizard.steps.${s}`))}
        current={0}
        actionRow={{ primary: { label: t("wizard.next"), onSelect: () => {} } }}
        loading={{ fields: 1 }}
      />
    );
  }
  return (
    <InstallWizard
      orgId={orgId}
      header={header}
      kinds={wizardKinds(read.data.kinds)}
      prefill={prefill}
    />
  );
}

function InstallWizard({
  orgId,
  header,
  kinds,
  prefill,
}: {
  orgId: string;
  header: { path: { label: string; href?: string }[]; title: string };
  kinds: ConnectorKind[];
  prefill: WizardPrefill | null;
}) {
  const wizard = useConnectorWizard(orgId, kinds, prefill ?? undefined);
  return (
    <WizardPage
      header={header}
      steps={wizard.steps}
      current={wizard.current}
      actionRow={wizard.actionRow}
    >
      {wizard.body}
    </WizardPage>
  );
}
