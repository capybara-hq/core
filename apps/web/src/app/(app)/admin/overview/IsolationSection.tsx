"use client";

import {
  CodeBlock,
  DateTime,
  ErrorDetail,
  OverviewSection,
  Stack,
  Subsection,
  Text,
  TextLink,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { PersonalModeNotice } from "../../../../components/plugins/PersonalModeNotice";
import {
  ISOLATION_PREFLIGHT_DOCS,
  isolationPrecheckCommand,
  storageObservation,
} from "../../../../lib/admin-isolation";
import { adminHealthQuery, adminIsolationQuery } from "../../../../lib/query/admin";
import { retryOnMountOf } from "../../../../lib/query/client";
import { useErrorMessage } from "../../../../lib/use-error-message";
import { HEALTH_POLL_MS } from "./HealthSection";

export function IsolationSection({ poll }: { poll: boolean }) {
  const t = useTranslations("admin.overview.isolation");
  const errorMessage = useErrorMessage();
  const query = adminIsolationQuery();
  const read = useQuery({
    ...query,
    retryOnMount: retryOnMountOf(query.queryKey),
    refetchInterval: poll ? HEALTH_POLL_MS : false,
    refetchIntervalInBackground: false,
  });
  // The health section already reads the running kernel version and displays private endpoint gaps.
  const { data: kernelVersion } = useQuery({
    ...adminHealthQuery(),
    enabled: false,
    select: (health) => health.kernel.version,
  });

  const status = read.data;
  if (!status) {
    return read.error ? (
      <OverviewSection
        title={t("title")}
        state="error"
        error={{
          summary: t("failed"),
          detail: errorMessage(read.error),
          onRetry: () => void read.refetch(),
        }}
      />
    ) : (
      <OverviewSection
        title={t("title")}
        state="loading"
        loading={[{ kind: "key-value", rows: 1 }]}
      />
    );
  }
  return (
    <OverviewSection title={t("title")} state="ready">
      <Stack gap={12}>
        {status.state === "not_configured" ? (
          <>
            <PersonalModeNotice
              storage={storageObservation(status.personalStorage, read.isRefetchError)}
            />
            <Text tone="muted">{t("states.not_configured")}</Text>
            {kernelVersion !== undefined && (
              <CodeBlock language="sh" text={isolationPrecheckCommand(kernelVersion)} copyable />
            )}
            <Text variant="prose">
              {t("postgres", {
                external: "--pg-socket <path> --pg-container <name>",
                bundled: "--bundled-postgres",
              })}
            </Text>
            <TextLink href={ISOLATION_PREFLIGHT_DOCS}>{t("preflight")}</TextLink>
          </>
        ) : (
          <>
            <Text tone={status.state === "failing" ? "fail" : "ink"}>
              {t(`states.${status.state}`)}
            </Text>
            {status.replicas
              .filter((replica) => replica.state !== "available")
              .map((replica) => (
                <Stack key={replica.replicaId} gap={4}>
                  {replica.state === "not_configured" ? (
                    <Text tone="warn">
                      {t("replicaNotConfigured", { replica: replica.replicaId })}
                    </Text>
                  ) : (
                    <ErrorDetail
                      summary={t("replicaFailure", {
                        replica: replica.replicaId,
                        check: t(`checks.${replica.failedCheck ?? "unknown"}`),
                      })}
                    />
                  )}
                  {replica.probedAt !== null && (
                    <Text tone="muted">
                      {t("lastChecked")} <DateTime value={replica.probedAt} />
                    </Text>
                  )}
                </Stack>
              ))}
            {status.state === "failing" && status.paused.length > 0 && (
              <Subsection title={t("paused")} variant="divided">
                <Stack gap={8}>
                  {status.paused.map((plugin) => (
                    <Stack key={`${plugin.plugin}/${plugin.version}`} gap={4}>
                      <Text variant="prose">
                        {t("pausedPlugin", {
                          plugin: plugin.plugin,
                          version: versionLabel(plugin.version),
                          replicas: plugin.replicas.join(", "),
                        })}
                      </Text>
                      {plugin.serving === "serving" ? (
                        <Text tone="muted">
                          {t("servingVersions", {
                            versions: plugin.servingVersions.map(versionLabel).join(", "),
                          })}
                        </Text>
                      ) : (
                        <Text tone="warn">{t(`serving.${plugin.serving}`)}</Text>
                      )}
                    </Stack>
                  ))}
                </Stack>
              </Subsection>
            )}
          </>
        )}
      </Stack>
    </OverviewSection>
  );
}
