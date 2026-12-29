"use client";

import {
  AttachmentChip,
  Button,
  Card,
  Field,
  FilePicker,
  Input,
  RadioGroup,
  Stack,
  Text,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { FormError } from "../../../../../components/form-error";

export type ImportSource = "file" | "npm" | "git";
export type Problem = { message: string; extra: string[] };

/**
 * A prominent error (e.g. `marketplace.integrity_mismatch`, `catalog.invalid_manifest`): the error
 * row in a danger card.
 */
export function ProminentError({ problem }: { problem: Problem }) {
  return (
    <Card tone="danger">
      <FormError message={problem.message} extra={problem.extra} />
    </Card>
  );
}

/** Whether the selected source has enough input to stage an import. */
export function isSourceInputMissing(
  source: ImportSource,
  file: File | null,
  pkg: string,
  gitUrl: string,
): boolean {
  if (source === "file") return file === null;
  if (source === "npm") return pkg.trim() === "";
  return gitUrl.trim() === "";
}

function SourceInputs({
  source,
  file,
  onFile,
  pkg,
  onPkg,
  version,
  onVersion,
  gitUrl,
  onGitUrl,
  gitRef,
  onGitRef,
  gitPath,
  onGitPath,
  fetching,
}: {
  source: ImportSource;
  file: File | null;
  onFile: (file: File | null) => void;
  pkg: string;
  onPkg: (value: string) => void;
  version: string;
  onVersion: (value: string) => void;
  gitUrl: string;
  onGitUrl: (value: string) => void;
  gitRef: string;
  onGitRef: (value: string) => void;
  gitPath: string;
  onGitPath: (value: string) => void;
  fetching: boolean;
}) {
  const t = useTranslations("catalog.admin.review");
  const tw = useTranslations("admin.extensions.wizard");

  if (source === "file") {
    return (
      <FilePicker
        label={tw("choose")}
        dropLabel={tw("drop")}
        accept=".tgz,application/gzip,application/x-gzip"
        disabled={fetching}
        onFiles={(files) => onFile(files[0] ?? null)}
      >
        {file !== null && (
          <AttachmentChip
            name={file.name}
            size={file.size}
            status="ready"
            onRemove={() => onFile(null)}
          />
        )}
      </FilePicker>
    );
  }
  if (source === "git") {
    return (
      <Stack gap={12}>
        <Field label={t("gitUrl")} help={t("gitUrlHelp")}>
          <Input
            value={gitUrl}
            placeholder="owner/repo"
            onChange={(e) => onGitUrl(e.target.value)}
          />
        </Field>
        <Field label={t("gitRef")} help={t("gitRefHelp")} optional>
          <Input value={gitRef} onChange={(e) => onGitRef(e.target.value)} />
        </Field>
        <Field label={t("gitPath")} help={t("gitPathHelp")} optional>
          <Input value={gitPath} onChange={(e) => onGitPath(e.target.value)} />
        </Field>
      </Stack>
    );
  }
  return (
    <Stack gap={12}>
      <Field label={tw("npmPackage")}>
        <Input value={pkg} onChange={(e) => onPkg(e.target.value)} />
      </Field>
      <Field label={tw("npmVersion")} help={tw("npmVersionHelp")}>
        <Input value={version} onChange={(e) => onVersion(e.target.value)} />
      </Field>
    </Stack>
  );
}

/** Step 0 of the plugin import wizard: pick a file, npm package, or git repository. */
export function SourceStep({
  stagedProblem,
  onRestart,
  source,
  onSourceChange,
  file,
  onFile,
  pkg,
  onPkg,
  version,
  onVersion,
  gitUrl,
  onGitUrl,
  gitRef,
  onGitRef,
  gitPath,
  onGitPath,
  fetching,
  fetchError,
}: {
  stagedProblem: Problem | null;
  onRestart: () => void;
  source: ImportSource;
  onSourceChange: (source: ImportSource) => void;
  file: File | null;
  onFile: (file: File | null) => void;
  pkg: string;
  onPkg: (value: string) => void;
  version: string;
  onVersion: (value: string) => void;
  gitUrl: string;
  onGitUrl: (value: string) => void;
  gitRef: string;
  onGitRef: (value: string) => void;
  gitPath: string;
  onGitPath: (value: string) => void;
  fetching: boolean;
  fetchError: Problem | undefined;
}) {
  const t = useTranslations("catalog.admin.review");

  if (stagedProblem !== null) {
    return (
      <Card tone="danger">
        <Stack gap={8}>
          <FormError message={stagedProblem.message} extra={stagedProblem.extra} />
          <Text tone="muted">{t("gone")}</Text>
          <Stack direction="row">
            <Button onClick={onRestart}>{t("restart")}</Button>
          </Stack>
        </Stack>
      </Card>
    );
  }

  return (
    <Stack gap={16}>
      <Card title={t("sourceLabel")}>
        <RadioGroup
          label={t("sourceLabel")}
          variant="card"
          value={source}
          onChange={(v) => onSourceChange(v as ImportSource)}
          options={[
            { value: "file", label: t("sourceFile"), description: t("sourceFileHint") },
            { value: "npm", label: t("sourceNpm"), description: t("sourceNpmHint") },
            { value: "git", label: t("sourceGit"), description: t("sourceGitHint") },
          ]}
        />
      </Card>
      <SourceInputs
        source={source}
        file={file}
        onFile={onFile}
        pkg={pkg}
        onPkg={onPkg}
        version={version}
        onVersion={onVersion}
        gitUrl={gitUrl}
        onGitUrl={onGitUrl}
        gitRef={gitRef}
        onGitRef={onGitRef}
        gitPath={gitPath}
        onGitPath={onGitPath}
        fetching={fetching}
      />
      {fetchError !== undefined && <ProminentError problem={fetchError} />}
    </Stack>
  );
}
