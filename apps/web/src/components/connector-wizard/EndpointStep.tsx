"use client";

import { Card, Field, Input, RadioGroup, Stack, Textarea } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { CONNECTOR_DESCRIPTION_MAX, type ConnectorKind } from "../../lib/connectors";
import { NAME_MAX, SLUG_MAX, type SpecFile } from "./model";

function OpenApiEndpointFields({
  specSource,
  onSpecSource,
  specUrl,
  onSpecUrl,
  specFile,
  onPickFile,
  baseUrl,
  onBaseUrl,
  errorOf,
}: {
  specSource: "url" | "file";
  onSpecSource(v: "url" | "file"): void;
  specUrl: string;
  onSpecUrl(v: string): void;
  specFile: SpecFile | undefined;
  onPickFile(file: File | undefined): void;
  baseUrl: string;
  onBaseUrl(v: string): void;
  errorOf(k: string): { error?: string };
}) {
  const t = useTranslations("connectors");

  return (
    <>
      <RadioGroup
        label={t("wizard.specSourceLabel")}
        value={specSource}
        onChange={(v) => onSpecSource(v as "url" | "file")}
        options={(["url", "file"] as const).map((k) => ({
          value: k,
          label: t(`wizard.specSource.${k}`),
        }))}
      />
      {specSource === "url" ? (
        <Field
          label={t("wizard.specUrlLabel")}
          required
          help={t("reach.withHelp", { help: t("wizard.specUrlHelp") })}
          {...errorOf("specUrl")}
        >
          <Input
            type="url"
            placeholder="https://"
            value={specUrl}
            onChange={(e) => onSpecUrl(e.target.value)}
          />
        </Field>
      ) : (
        <Field
          label={t("wizard.specFileLabel")}
          required
          help={
            specFile !== undefined
              ? t("wizard.specFileChosen", { name: specFile.name })
              : t("wizard.specFileHelp")
          }
          {...errorOf("specFile")}
        >
          <Input
            type="file"
            accept=".json,.yaml,.yml,application/json,application/yaml,text/yaml"
            onChange={(e) => onPickFile(e.target.files?.[0])}
          />
        </Field>
      )}
      <Field
        label={t("wizard.baseUrlLabel")}
        optional
        help={t("reach.withHelp", { help: t("wizard.baseUrlHelp") })}
      >
        <Input
          type="url"
          placeholder="https://"
          value={baseUrl}
          onChange={(e) => onBaseUrl(e.target.value)}
        />
      </Field>
    </>
  );
}

export function EndpointStep(props: {
  connector: ConnectorKind;
  name: string;
  onName(v: string): void;
  slug: string;
  onSlug(v: string): void;
  description: string;
  onDescription(v: string): void;
  url: string;
  onUrl(v: string): void;
  specSource: "url" | "file";
  onSpecSource(v: "url" | "file"): void;
  specUrl: string;
  onSpecUrl(v: string): void;
  specFile: SpecFile | undefined;
  onPickFile(file: File | undefined): void;
  baseUrl: string;
  onBaseUrl(v: string): void;
  fieldErrors: Record<string, string>;
}) {
  const t = useTranslations("connectors");
  const errorOf = (k: string) =>
    props.fieldErrors[k] !== undefined ? { error: props.fieldErrors[k] as string } : {};

  return (
    <Card title={t("wizard.endpointTitle")}>
      <Stack gap={12}>
        <Field
          label={t("form.nameLabel")}
          required
          count={{ value: props.name.length, max: NAME_MAX }}
          {...errorOf("name")}
        >
          <Input
            maxLength={NAME_MAX}
            value={props.name}
            onChange={(e) => props.onName(e.target.value)}
          />
        </Field>
        <Field label={t("form.slugLabel")} optional help={t("form.slugHelp")}>
          <Input
            maxLength={SLUG_MAX}
            value={props.slug}
            onChange={(e) => props.onSlug(e.target.value)}
          />
        </Field>
        <Field
          label={t("form.descriptionLabel")}
          optional
          help={t("form.descriptionHint")}
          count={{ value: props.description.length, max: CONNECTOR_DESCRIPTION_MAX }}
        >
          <Textarea
            name="connector-description"
            rows={2}
            maxLength={CONNECTOR_DESCRIPTION_MAX}
            value={props.description}
            onChange={(e) => props.onDescription(e.target.value)}
          />
        </Field>
        {props.connector === "mcp" ? (
          <Field
            label={t("form.urlLabel")}
            required
            help={t("reach.withHelp", { help: t("form.urlHelp") })}
            {...errorOf("url")}
          >
            <Input
              type="url"
              placeholder="https://"
              value={props.url}
              onChange={(e) => props.onUrl(e.target.value)}
            />
          </Field>
        ) : (
          <OpenApiEndpointFields
            specSource={props.specSource}
            onSpecSource={props.onSpecSource}
            specUrl={props.specUrl}
            onSpecUrl={props.onSpecUrl}
            specFile={props.specFile}
            onPickFile={props.onPickFile}
            baseUrl={props.baseUrl}
            onBaseUrl={props.onBaseUrl}
            errorOf={errorOf}
          />
        )}
      </Stack>
    </Card>
  );
}
