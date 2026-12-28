import type { ReactNode } from "react";
import { SkeletonGroup, SkeletonText } from "../display/skeleton";
import { Icon } from "../icons/icon";
import { Stack } from "../layout/index";
import { useDesignT } from "../provider";
import { ActionRow, type ActionRowProps, Body, type PageHeaderProps } from "../shell/index";
import {
  type BlockShape,
  type FieldShape,
  LoadingBlocks,
  LoadingFields,
  loadingActionRow,
  loadingHeader,
  TemplateFrame,
  TemplateHead,
} from "./frame";

/**
 * T9 wizard: Centered + a step bar + an ActionRow that is always there (one step draws no step
 * bar). `loading` draws the frame while the wizard's data is on the way (spec §5.5): the header
 * keeps its rows, the step bar is real (the steps are static), the ActionRow stays with its buttons
 * disabled, and the step's body is one card (a title slot, `fields` field placeholders) in place of
 * `children`; a step whose body is no card (a review stack) passes `content` (`BlockShape[]`)
 * instead, drawn in a gap-16 stack as the loaded step stacks its parts. A step that is its own
 * sections (each `FormSection` saying for itself whether it is loading, so static titles and ready
 * parts render for real) passes `keep`: its `children` render as they are inside the page's one
 * busy region. One busy announcement.
 */
export function WizardPage({
  header,
  steps,
  current,
  actionRow,
  loading,
  children,
}: {
  header: PageHeaderProps;
  steps: string[];
  current: number;
  actionRow: ActionRowProps;
  loading?:
    | { fields: number | FieldShape[] }
    | { content: BlockShape[] }
    | { keep: true }
    | undefined;
  children?: ReactNode;
}) {
  const t = useDesignT();
  const shown = Math.min(current + 1, steps.length);
  const page = (
    <>
      <TemplateHead header={loading ? loadingHeader(header) : header} />
      <Body layout="centered" loose width="content">
        {steps.length > 1 ? (
          <>
            {/* Compact shows this count in place of the step list (hidden there), so it carries the
                step's name for assistive technology: "Step 2 of 4: <label>". */}
            <p className="cb-steps-count" data-part="step-count">
              <span aria-hidden="true">{`${shown} / ${steps.length}`}</span>
              <span className="cb-sr-only">
                {t("shell.stepOf")
                  .replace("{n}", String(shown))
                  .replace("{m}", String(steps.length))
                  .replace("{label}", () => steps[shown - 1] ?? "")}
              </span>
            </p>
            <ol className="cb-steps" aria-label={t("shell.steps")}>
              {steps.map((label, i) => {
                let state: "done" | "current" | "todo" = "todo";
                if (i < current) state = "done";
                else if (i === current) state = "current";
                return (
                  <li
                    // biome-ignore lint/suspicious/noArrayIndexKey: static steps; labels may repeat
                    key={`${i}-${label}`}
                    className="cb-step"
                    data-step={i + 1}
                    data-state={state}
                    {...(state === "current" ? { "aria-current": "step" as const } : {})}
                  >
                    <span className="cb-step-mark">
                      {state === "done" ? <Icon name="check" size={12} /> : String(i + 1)}
                    </span>
                    <span className="cb-step-label">{label}</span>
                  </li>
                );
              })}
            </ol>
          </>
        ) : null}
        <WizardBody loading={loading}>{children}</WizardBody>
      </Body>
      <ActionRow {...(loading ? loadingActionRow(actionRow) : actionRow)} />
    </>
  );
  return (
    <TemplateFrame template="WizardPage">
      {loading ? (
        <SkeletonGroup label={header.title || t("table.loading")}>{page}</SkeletonGroup>
      ) : (
        page
      )}
    </TemplateFrame>
  );
}

function WizardBody({
  loading,
  children,
}: {
  loading?:
    | { fields: number | FieldShape[] }
    | { content: BlockShape[] }
    | { keep: true }
    | undefined;
  children?: ReactNode;
}) {
  if (!loading || "keep" in loading) return <>{children}</>;
  if ("content" in loading) return <LoadingBlocks blocks={loading.content} />;
  // The Card frame, its title slot taking the head's width (a bare slot in the Card's
  // title would be an auto-width flex item, its percentage bar 0 px wide).
  return (
    <section className="cb-card" data-part="card">
      <header className="cb-card-head">
        <div className="cb-card-title" data-loading="true">
          <SkeletonText width="30%" />
        </div>
      </header>
      <div className="cb-card-body">
        <Stack gap={16}>
          <LoadingFields fields={loading.fields} />
        </Stack>
      </div>
    </section>
  );
}
