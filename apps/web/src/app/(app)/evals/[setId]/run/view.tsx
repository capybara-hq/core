"use client";

import {
  type ActionRowProps,
  Card,
  Field,
  FormSection,
  formatDateTime,
  Input,
  KeyValue,
  RadioGroup,
  Select,
  Stack,
  Switch,
  Text,
  Textarea,
  useTimeZone,
  WizardPage,
} from "@capybara-hq/design";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useEffect, useState } from "react";
import { ErrorFrame } from "../../../../../components/ErrorFrame";
import { FormError } from "../../../../../components/form-error";
import { ModelParams } from "../../../../../components/ModelParams";
import { NoAccess } from "../../../../../components/NoAccess";
import { usePagePath, usePathWord } from "../../../../../components/shell/path";
import { grouped, useFormatCost } from "../../../../../components/TrajectoryParts";
import { Link, useRouter } from "../../../../../i18n/navigation";
import {
  type Agent,
  findModel,
  keepDeclared,
  type ParamValue,
  type ProviderModels,
} from "../../../../../lib/agents";
import { ApiClientError, issueLines } from "../../../../../lib/api";
import type { ModelRef } from "../../../../../lib/conversations";
import {
  EVAL_PURPOSE,
  type EvalCandidate,
  type EvalEstimate,
  type EvalMode,
  type EvalSetDetail,
  type PurposeView,
  startEvalRun,
} from "../../../../../lib/evals";
import { labelLocale, modelLabel } from "../../../../../lib/extension-label";
import { agentQuery, agentVersionsQuery } from "../../../../../lib/query/agents";
import { retryOnMountOf } from "../../../../../lib/query/client";
import { modelsQuery } from "../../../../../lib/query/conversation";
import { type EstimateBody, evalEstimateQuery, evalSetQuery } from "../../../../../lib/query/evals";
import { keys } from "../../../../../lib/query/keys";
import { useAppMutation } from "../../../../../lib/query/mutation";
import { usePageQuery } from "../../../../../lib/query/page-query";
import { orgPurposesQuery } from "../../../../../lib/query/settings";
import { useWorkspace } from "../../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../../lib/use-error-message";
import NotFound from "../../../not-found";

const STEPS = ["candidate", "judge", "confirm"] as const;

/** 下拉框的值：`provider/model`（供应商插件名不含 `/`，模型 id 可能含）。 */
const encode = (r: ModelRef) => `${r.provider}/${r.model}`;
function decode(v: string): ModelRef | null {
  const i = v.indexOf("/");
  return i <= 0 ? null : { provider: v.slice(0, i), model: v.slice(i + 1) };
}

/** The org settings models page's 用途默认 tab (linked while the judge purpose `eval` is unmapped). */
const PURPOSES_HREF = "/capabilities/models?tab=purposes";

/**
 * `/evals/[setId]/run`: run an eval (WizardPage, three steps).
 * 1. Mode and candidate: single step / whole run, agent version, model and parameters (reusing
 *    ModelParams), instruction override; what is left alone keeps each case's own setting;
 * 2. the judge switch (disabled when the `eval` purpose has no effective mapping, linking to the
 *    purpose settings) and the token cap (empty: the deployment default);
 * 3. the estimate (D5: requests, tokens, cost and the cap) and confirmation; starting opens the run.
 * From the query cache (the layout prefetched it on a first load): the set, its agent and the
 * models (required) and the model purposes (a section: `null` when they could not be read, the
 * judge step draws the error). The estimate follows the input (its own read per input, debounced).
 */
type EstimateState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; estimate: EvalEstimate; cap: number }
  | { kind: "error"; message: string; lines: string[] };

export default function RunWizardView({ setId }: { setId: string }) {
  const ws = useWorkspace({ min: "admin" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <RunWizardData orgId={ws.orgId} setId={setId} />;
}

/**
 * The first step while the wizard's data loads: its two sections with their real titles; the mode's
 * two radio cards, then the candidate's version and model selects and the instruction switch.
 */
function FirstStepLoading() {
  const t = useTranslations("evals");
  return (
    <Stack gap={24}>
      <FormSection
        id="mode"
        title={t("wizard.mode")}
        loading={{ fields: [{ control: "radio-cards", options: 2 }] }}
      />
      <FormSection
        id="candidate"
        title={t("wizard.candidate")}
        description={t("wizard.candidateHint")}
        loading={{ fields: [{ control: "select" }, { control: "select" }, { control: "switch" }] }}
      />
    </Stack>
  );
}

function RunWizardData({ orgId, setId }: { orgId: string; setId: string }) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("evals");
  const tc = useTranslations("common");
  const router = useRouter();
  const set = usePageQuery(evalSetQuery(orgId, setId));
  const agentId = set.kind === "ready" ? set.data.agentId : undefined;
  const agent = usePageQuery({
    ...agentQuery(orgId, agentId ?? ""),
    enabled: agentId !== undefined,
  });
  const models = usePageQuery(modelsQuery(orgId));
  const purposesQ = orgPurposesQuery(orgId);
  const purposes = useQuery({ ...purposesQ, retryOnMount: retryOnMountOf(purposesQ.queryKey) });
  // A section read: without it the version options still list, only without their saved time
  const versionsQ = agentVersionsQuery(orgId, agentId ?? "");
  const versions = useQuery({
    ...versionsQ,
    enabled: agentId !== undefined,
    retryOnMount: retryOnMountOf(versionsQ.queryKey),
  });
  const reads = [set, agent, models];
  for (const r of reads) if (r.kind === "notFound") return <NotFound />;
  for (const r of reads) if (r.kind === "error") return <ErrorFrame reset={r.retry} />;
  if (set.kind !== "ready" || agent.kind !== "ready" || models.kind !== "ready") {
    return (
      <WizardPage
        header={{
          path: [
            ...scope,
            pw("evals", "/evals"),
            { label: setId, href: `/evals/${encodeURIComponent(setId)}` },
            pw("run"),
          ],
          title: t("wizard.title"),
        }}
        steps={STEPS.map((x) => t(`wizard.steps.${x}`))}
        current={0}
        actionRow={{
          cancel: {
            label: tc("cancel"),
            onSelect: () => router.push(`/evals/${encodeURIComponent(setId)}`),
          },
          primary: { label: t("wizard.next"), onSelect: () => {} },
        }}
        loading={{ keep: true }}
      >
        <FirstStepLoading />
      </WizardPage>
    );
  }
  let resolvedPurposes: PurposeView[] | null | undefined;
  if (purposes.data !== undefined) {
    resolvedPurposes = purposes.data.purposes;
  } else if (purposes.error) {
    resolvedPurposes = null;
  }
  return (
    <RunWizard
      orgId={orgId}
      set={set.data}
      agent={agent.data}
      providers={models.data.providers}
      savedAt={
        new Map((versions.data?.versions ?? []).map((v) => [v.version, v.createdAt] as const))
      }
      purposes={resolvedPurposes}
    />
  );
}

/** How long the input rests before it is estimated (no read per keystroke). */
function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  // ssr-exempt: the estimate follows the person's input (from step 2), never the first paint
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/** 改动后等多久再估算（输入上限、参数时不逐键请求；内核只读用例上存好的计划列）。 */
const ESTIMATE_DEBOUNCE_MS = 500;

type EvalsT = ReturnType<typeof useTranslations<"evals">>;

function resolveCapError(
  cap: number | null,
  caps: { defaultTokenCap: number; maxTokenCap: number } | null,
  t: EvalsT,
): string | undefined {
  if (cap === null) return undefined;
  if (!(Number.isInteger(cap) && cap >= 1)) return t("wizard.tokenCapInvalid");
  if (caps !== null && cap > caps.maxTokenCap) {
    return t("wizard.tokenCapTooLarge", { max: grouped.format(caps.maxTokenCap) });
  }
  return undefined;
}

function resolveEstimateState(
  estimating: boolean,
  settledKey: string,
  estimateKey: string,
  estimateRead: {
    isPlaceholderData: boolean;
    isFetching: boolean;
    error: unknown;
    data: { estimate: EvalEstimate; effectiveTokenCap: number } | undefined;
  },
  errorMessage: (e: unknown) => string,
): EstimateState {
  if (!estimating) return { kind: "idle" };
  if (settledKey !== estimateKey || estimateRead.isPlaceholderData || estimateRead.isFetching) {
    return { kind: "loading" };
  }
  if (estimateRead.error) {
    return {
      kind: "error",
      message: errorMessage(estimateRead.error),
      lines: issueLines(estimateRead.error),
    };
  }
  if (estimateRead.data !== undefined) {
    return {
      kind: "ready",
      estimate: estimateRead.data.estimate,
      cap: estimateRead.data.effectiveTokenCap,
    };
  }
  return { kind: "loading" };
}

function CandidateStep({
  mode,
  setMode,
  version,
  setVersion,
  versions,
  versionLabel,
  model,
  modelOptions,
  providers,
  setModel,
  decl,
  params,
  setParams,
  override,
  setOverride,
  instructions,
  setInstructions,
}: {
  mode: EvalMode;
  setMode: (mode: EvalMode) => void;
  version: string;
  setVersion: (version: string) => void;
  versions: number[];
  versionLabel: (n: number) => string;
  model: string;
  modelOptions: { value: string; label: string }[];
  providers: ProviderModels[];
  setModel: (model: string) => void;
  decl: NonNullable<ReturnType<typeof findModel>>["parameters"];
  params: Record<string, ParamValue>;
  setParams: (
    updater:
      | Record<string, ParamValue>
      | ((p: Record<string, ParamValue>) => Record<string, ParamValue>),
  ) => void;
  override: boolean;
  setOverride: (override: boolean) => void;
  instructions: string;
  setInstructions: (instructions: string) => void;
}) {
  const t = useTranslations("evals");
  const locale = useLocale();
  return (
    <Stack gap={24}>
      <FormSection id="mode" title={t("wizard.mode")}>
        <RadioGroup
          label={t("wizard.mode")}
          variant="card"
          value={mode}
          onChange={(v) => setMode(v as EvalMode)}
          options={(["step", "run"] as const).map((m) => ({
            value: m,
            label: t(`mode.${m}`),
            description: t(`mode.${m}Hint`),
          }))}
        />
      </FormSection>
      <FormSection
        id="candidate"
        title={t("wizard.candidate")}
        description={t("wizard.candidateHint")}
      >
        <Stack gap={12}>
          <Field label={t("wizard.version")}>
            <Select
              value={version}
              onChange={(e) => setVersion(e.target.value)}
              options={[
                { value: "", label: t("wizard.versionKeep") },
                ...versions.map((v) => ({ value: String(v), label: versionLabel(v) })),
              ]}
            />
          </Field>
          <Field label={t("wizard.model")}>
            <Select
              value={model}
              onChange={(e) => {
                const v = e.target.value;
                const r = v === "" ? null : decode(v);
                setModel(v);
                setParams((p) =>
                  r === null ? {} : keepDeclared(findModel(providers, r)?.parameters ?? [], p),
                );
              }}
              options={modelOptions}
            />
          </Field>
          {decl.length > 0 ? (
            <Stack gap={12}>
              <Text variant="small" tone="muted">
                {t("wizard.params")}
              </Text>
              <ModelParams parameters={decl} value={params} onChange={setParams} locale={locale} />
            </Stack>
          ) : null}
          <Stack direction="row" gap={12} align="center">
            <Switch
              label={t("wizard.instructionsOverride")}
              checked={override}
              onChange={setOverride}
            />
            <Text>{t("wizard.instructionsOverride")}</Text>
          </Stack>
          {override ? (
            <Field label={t("wizard.instructions")} help={t("wizard.instructionsHint")}>
              <Textarea
                value={instructions}
                rows={8}
                maxLength={100_000}
                onChange={(e) => setInstructions(e.target.value)}
              />
            </Field>
          ) : null}
        </Stack>
      </FormSection>
    </Stack>
  );
}

function JudgeStep({
  judge,
  judgeAvailable,
  setJudgeOn,
  purposes,
  caps,
  capError,
  tokenCap,
  setTokenCap,
}: {
  judge: boolean;
  judgeAvailable: boolean;
  setJudgeOn: (value: boolean) => void;
  purposes: PurposeView[] | null | undefined;
  caps: { defaultTokenCap: number; maxTokenCap: number } | null;
  capError: string | undefined;
  tokenCap: string;
  setTokenCap: (value: string) => void;
}) {
  const t = useTranslations("evals");
  const errorMessage = useErrorMessage();
  let judgeNotice: ReactNode = null;
  if (purposes === null) {
    judgeNotice = <FormError message={errorMessage(new ApiClientError(0, "unknown", ""))} />;
  } else if (!judgeAvailable) {
    judgeNotice = (
      <Stack gap={4}>
        <Text tone="warn">{t("wizard.judgeUnmapped")}</Text>
        <Link href={PURPOSES_HREF}>{t("wizard.judgeConfigure")}</Link>
      </Stack>
    );
  }
  return (
    <Stack gap={24}>
      <FormSection id="judge" title={t("wizard.judge")} description={t("wizard.judgeHint")}>
        <Stack gap={8}>
          <Stack direction="row" gap={12} align="center">
            <Switch
              label={t("wizard.judge")}
              checked={judge}
              disabled={!judgeAvailable}
              onChange={setJudgeOn}
            />
            <Text tone={judgeAvailable ? "ink" : "muted"}>{t("wizard.judge")}</Text>
          </Stack>
          {judgeNotice}
        </Stack>
      </FormSection>
      <FormSection id="cap" title={t("wizard.tokenCap")}>
        <Field
          label={t("wizard.tokenCap")}
          help={
            caps === null
              ? t("wizard.tokenCapHint")
              : `${t("wizard.tokenCapRange", {
                  default: grouped.format(caps.defaultTokenCap),
                  max: grouped.format(caps.maxTokenCap),
                })} ${t("wizard.tokenCapHint")}`
          }
          {...(capError !== undefined && { error: capError })}
        >
          <Input
            type="number"
            min={1}
            step={1}
            value={tokenCap}
            onChange={(e) => setTokenCap(e.target.value)}
          />
        </Field>
      </FormSection>
    </Stack>
  );
}

function ConfirmStep({
  mode,
  version,
  versionLabel,
  refModel,
  model,
  modelOptions,
  judge,
  estimate,
  startError,
}: {
  mode: EvalMode;
  version: string;
  versionLabel: (n: number) => string;
  refModel: ModelRef | null;
  model: string;
  modelOptions: { value: string; label: string }[];
  judge: boolean;
  estimate: EstimateState;
  startError: { message: string; lines: string[] } | null;
}) {
  const t = useTranslations("evals");
  let estimateBody: ReactNode = <Text tone="muted">{t("wizard.estimating")}</Text>;
  if (estimate.kind === "ready") {
    estimateBody = <EstimateView estimate={estimate.estimate} cap={estimate.cap} />;
  } else if (estimate.kind === "error") {
    estimateBody = <FormError message={estimate.message} extra={estimate.lines} />;
  }
  return (
    <Stack gap={16}>
      <KeyValue
        keyWidth="16ch"
        rows={[
          { k: t("wizard.summary.mode"), v: t(`mode.${mode}`) },
          {
            k: t("wizard.version"),
            v: version === "" ? t("wizard.versionKeep") : versionLabel(Number(version)),
          },
          {
            k: t("wizard.model"),
            v:
              refModel === null
                ? t("wizard.modelKeep")
                : (modelOptions.find((o) => o.value === model)?.label ?? encode(refModel)),
          },
          {
            k: t("wizard.summary.judge"),
            v: judge ? t("wizard.summary.on") : t("wizard.summary.off"),
          },
        ]}
      />
      <section aria-label={t("wizard.estimate.title")}>
        <Card title={t("wizard.estimate.title")}>{estimateBody}</Card>
      </section>
      {startError !== null ? (
        <FormError message={startError.message} extra={startError.lines} />
      ) : null}
    </Stack>
  );
}

function RunWizard({
  orgId,
  set,
  agent,
  providers,
  savedAt,
  purposes,
}: {
  orgId: string;
  set: EvalSetDetail;
  agent: Agent;
  providers: ProviderModels[];
  /** Each version's saved time (empty while the versions load or when they could not be read). */
  savedAt: ReadonlyMap<number, string>;
  /** `null` when they could not be read; `undefined` while they load. */
  purposes: PurposeView[] | null | undefined;
}) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("evals");
  const tc = useTranslations("common");
  const locale = useLocale();
  const timeZone = useTimeZone();
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const setHref = `/evals/${encodeURIComponent(set.id)}`;
  // Whether the judge purpose is mapped: when it could not be read the error shows and the judge
  // switch is disabled too
  const judgeAvailable =
    purposes != null && purposes.find((p) => p.purpose === EVAL_PURPOSE)?.effective != null;

  const [step, setStep] = useState(0);
  const [mode, setMode] = useState<EvalMode>("step");
  const [version, setVersion] = useState("");
  const [model, setModel] = useState("");
  const [params, setParams] = useState<Record<string, ParamValue>>({});
  const [override, setOverride] = useState(false);
  const [instructions, setInstructions] = useState(agent.definition.instructions);
  const [judgeOn, setJudgeOn] = useState(false);
  const [tokenCap, setTokenCap] = useState("");
  /** 部署默认与部署上限（来自最近一次估算响应）。 */
  const [caps, setCaps] = useState<{ defaultTokenCap: number; maxTokenCap: number } | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<{ message: string; lines: string[] } | null>(null);

  const ref = model === "" ? null : decode(model);
  const decl = ref === null ? [] : (findModel(providers, ref)?.parameters ?? []);
  const judge = judgeOn && judgeAvailable;
  const cap = tokenCap.trim() === "" ? null : Number(tokenCap);
  const capError = resolveCapError(cap, caps, t);
  const capInvalid = capError !== undefined;

  const candidate = (): EvalCandidate => ({
    ...(version !== "" && { agentVersion: Number(version) }),
    ...(ref !== null && { model: ref }),
    ...(ref !== null && Object.keys(params).length > 0 && { modelParams: params }),
    ...(override && { instructions }),
  });
  const input = () => ({ mode, candidate: candidate(), judge });
  const estimateBody: EstimateBody = { ...input(), ...(cap !== null && { tokenCap: cap }) };
  const estimateKey = JSON.stringify(estimateBody);
  const estimating = step >= 1 && !capInvalid;
  // From the second step on, any change (the cap too) estimates again once the input rested; an
  // invalid cap reads nothing. Each input is its own read: a slow answer for an older input never
  // shows for the current one. The last answer stays (as a placeholder) for the caps it carries.
  const settledKey = useDebounced(estimateKey, ESTIMATE_DEBOUNCE_MS);
  const settled = JSON.parse(settledKey) as EstimateBody;
  const estimateRead = useQuery({
    ...evalEstimateQuery(orgId, set.id, settled),
    enabled: estimating && settledKey === estimateKey,
    placeholderData: keepPreviousData,
  });
  const estimate = resolveEstimateState(
    estimating,
    settledKey,
    estimateKey,
    estimateRead,
    errorMessage,
  );
  const answered = estimateRead.isPlaceholderData ? undefined : estimateRead.data;
  useEffect(() => {
    if (answered !== undefined)
      setCaps({ defaultTokenCap: answered.defaultTokenCap, maxTokenCap: answered.maxTokenCap });
  }, [answered]);
  const startRun = useAppMutation({
    fn: (body: EstimateBody) => startEvalRun(orgId, set.id, body),
    invalidates: () => [keys.org(orgId).evalRuns(set.id)],
  });

  const start = async () => {
    setStarting(true);
    setStartError(null);
    try {
      const { run } = await startRun.mutateAsync({
        ...input(),
        ...(cap !== null && { tokenCap: cap }),
      });
      router.push(`/evals/runs/${encodeURIComponent(run.id)}`);
    } catch (e) {
      setStartError({ message: errorMessage(e), lines: issueLines(e) });
      setStarting(false);
    }
  };

  const next = () => {
    setStartError(null);
    setStep((s) => s + 1);
  };

  const actionRow: ActionRowProps = {
    cancel: { label: tc("cancel"), onSelect: () => router.push(setHref) },
    ...(step > 0 && {
      secondary: { label: t("wizard.back"), onSelect: () => setStep((s) => s - 1) },
    }),
    primary:
      step < STEPS.length - 1
        ? { label: t("wizard.next"), onSelect: next, disabled: step === 1 && capInvalid }
        : {
            label: t("wizard.start"),
            onSelect: () => void start(),
            loading: starting,
            disabled: estimate.kind !== "ready" || capInvalid || starting,
          },
  };

  const versions = Array.from({ length: agent.currentVersion }, (_, i) => agent.currentVersion - i);
  // `v6 · 当前 · 2026-11-07 21:30`: the agent's current version is marked, the saved time follows
  const versionLabel = (n: number) => {
    const at = savedAt.get(n);
    return [
      t("wizard.versionValue", { n }),
      ...(n === agent.currentVersion ? [t("wizard.versionCurrent")] : []),
      ...(at !== undefined ? [formatDateTime(at, "full", timeZone)] : []),
    ].join(" · ");
  };
  const modelOptions = [
    { value: "", label: t("wizard.modelKeep") },
    ...providers.flatMap((p) =>
      p.models.map((m) => ({
        value: encode({ provider: p.provider, model: m.id }),
        label: modelLabel(
          { name: p.provider, displayName: p.displayName },
          m.displayName || m.id,
          labelLocale(locale),
        ),
      })),
    ),
  ];

  let body: ReactNode;
  if (step === 0) {
    body = (
      <CandidateStep
        mode={mode}
        setMode={setMode}
        version={version}
        setVersion={setVersion}
        versions={versions}
        versionLabel={versionLabel}
        model={model}
        modelOptions={modelOptions}
        providers={providers}
        setModel={setModel}
        decl={decl}
        params={params}
        setParams={setParams}
        override={override}
        setOverride={setOverride}
        instructions={instructions}
        setInstructions={setInstructions}
      />
    );
  } else if (step === 1) {
    body = (
      <JudgeStep
        judge={judge}
        judgeAvailable={judgeAvailable}
        setJudgeOn={setJudgeOn}
        purposes={purposes}
        caps={caps}
        capError={capError}
        tokenCap={tokenCap}
        setTokenCap={setTokenCap}
      />
    );
  } else {
    body = (
      <ConfirmStep
        mode={mode}
        version={version}
        versionLabel={versionLabel}
        refModel={ref}
        model={model}
        modelOptions={modelOptions}
        judge={judge}
        estimate={estimate}
        startError={startError}
      />
    );
  }

  return (
    <WizardPage
      header={{
        path: [...scope, pw("evals", "/evals"), { label: set.name, href: setHref }, pw("run")],
        title: t("wizard.title"),
      }}
      steps={STEPS.map((s) => t(`wizard.steps.${s}`))}
      current={step}
      actionRow={actionRow}
    >
      {body}
    </WizardPage>
  );
}

/**
 * 估算数字（D5）与本次生效的 token 上限：总数含评委，评委的份额单列；预计（总数）超过上限时提示会在上限处停下。
 */
function EstimateView({ estimate: e, cap }: { estimate: EvalEstimate; cap: number }) {
  const t = useTranslations("evals.wizard.estimate");
  const formatCost = useFormatCost();
  const judgeTokens = e.judgeTokens ?? 0;
  return (
    <Stack gap={8}>
      <KeyValue
        keyWidth="16ch"
        rows={[
          { k: t("cases"), v: grouped.format(e.cases) },
          { k: t("modelRequests"), v: grouped.format(e.modelRequests) },
          { k: t("judgeRequests"), v: grouped.format(e.judgeRequests) },
          { k: t("tokens"), v: grouped.format(e.estimatedTokens) },
          ...(judgeTokens > 0
            ? [
                {
                  k: t("judgeShare"),
                  v: t("judgeShareValue", {
                    tokens: grouped.format(judgeTokens),
                    cost: formatCost(e.judgeCost ?? null, e.currency),
                  }),
                },
              ]
            : []),
          { k: t("cost"), v: formatCost(e.estimatedCost, e.currency) },
          { k: t("tokenCap"), v: grouped.format(cap) },
        ]}
      />
      {e.estimatedTokens > cap ? <Text tone="warn">{t("overCap")}</Text> : null}
    </Stack>
  );
}
