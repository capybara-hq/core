import { type JSX, type ReactNode, useState } from "react";
import { Button } from "../../controls/button";
import { Icon } from "../../icons/icon";
import { useDesignT } from "../../provider";
import { fillCopy } from "../tool-copy";
import {
  buildAnswer,
  buttonChoiceField,
  type Draft,
  initialDraft,
  type QuestionAnswer,
  type QuestionBlockProps,
  type QuestionField,
  QuestionFieldItem,
  type QuestionState,
  safeHttpUrl,
} from "./question-fields";
import { stackActions, whoNode } from "./shared";

type NonPendingQuestionState = Exclude<QuestionState, { kind: "pending" }>;
type ClosedQuestionState = Exclude<NonPendingQuestionState, { kind: "answered" }>;

function closedQuestionLabel(state: ClosedQuestionState, t: ReturnType<typeof useDesignT>): string {
  if (state.kind === "unconfirmed") return state.label;
  if (state.kind === "cancelled") {
    return state.label !== undefined ? state.label : t("hitl.cancelledQuestion");
  }
  if (state.kind === "skipped") return t("hitl.skipped");
  if (state.kind === "woken") return t("hitl.waitEnded");
  return t(state.wait === true ? "hitl.waitTimedOut" : "hitl.expiredQuestion");
}

function QuestionDoneView({
  title,
  state,
}: {
  title: string;
  state: NonPendingQuestionState;
}): JSX.Element {
  const t = useDesignT();
  const by = state.kind === "answered" || state.kind === "skipped" ? state.who : undefined;
  const who = by ? (
    <span className="cb-faint">
      {" · "}
      {whoNode(by)}
    </span>
  ) : null;
  let answer: ReactNode;
  if (state.kind === "answered") {
    const single = state.pairs.length === 1;
    answer = state.pairs.map(([k, v], i) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: pairs keep their order
      <div key={i} className="cb-tool-line" data-part="tool-line">
        <Icon name="corner-down-right" size={12} />
        <span className="cb-tool-label">
          <span className="cb-ink">
            {single ? v : fillCopy(t("hitl.pair"), { key: k, value: v })}
          </span>
          {i === state.pairs.length - 1 ? who : null}
        </span>
      </div>
    ));
  } else {
    answer = (
      <div className="cb-tool-line" data-part="tool-line">
        <Icon name="corner-down-right" size={12} />
        <span className="cb-tool-label">
          {closedQuestionLabel(state, t)}
          {who}
        </span>
      </div>
    );
  }
  return (
    <div className="cb-qa" data-part="question-done" data-state={state.kind}>
      <div className="cb-tool-line" data-part="tool-line">
        <span className="cb-tool-label">{title}</span>
      </div>
      {answer}
    </div>
  );
}

function QuestionPrimaryAction({
  buttons,
  hasFields,
  link,
  opened,
  busy,
  onSubmit,
  onAnswer,
}: {
  buttons: QuestionField | undefined;
  hasFields: boolean;
  link: string | undefined;
  opened: boolean;
  busy: boolean;
  onSubmit(): void;
  onAnswer?: ((answer: QuestionAnswer) => void) | undefined;
}): JSX.Element | null {
  const t = useDesignT();
  if (buttons) {
    return (
      <>
        {(buttons.choices ?? []).map((c, i) => (
          <Button
            key={String(c.value)}
            variant={i === 0 && !link ? "primary" : "default"}
            disabled={busy}
            data-choice={String(c.value)}
            onClick={() => onAnswer?.({ [buttons.key]: c.value })}
          >
            {c.label}
          </Button>
        ))}
      </>
    );
  }
  if (hasFields) {
    return (
      <Button variant={link ? "default" : "primary"} disabled={busy} onClick={onSubmit}>
        {t("hitl.answer")}
      </Button>
    );
  }
  if (link && opened) {
    // URL mode: once the page was opened, the person says they are done.
    return (
      <Button variant="primary" disabled={busy} onClick={() => onAnswer?.({})}>
        {t("hitl.done")}
      </Button>
    );
  }
  return null;
}

/** A question (§6.16.12): `AskUserQuestion` or a connector's elicitation. */
export function QuestionBlock(p: QuestionBlockProps): JSX.Element {
  const t = useDesignT();
  const [draft, setDraft] = useState<Draft>(() => initialDraft(p.fields, p.defaultDraft));
  const [missing, setMissing] = useState<string[]>([]);
  const [opened, setOpened] = useState(false);
  const s = p.state;

  if (s.kind !== "pending") {
    return <QuestionDoneView title={p.title} state={s} />;
  }

  const busy = s.busy === true;
  const link = safeHttpUrl(p.url);
  const single = p.fields.length === 1;
  const buttons = buttonChoiceField(p.fields);
  const submit = () => {
    const built = buildAnswer(p.fields, draft);
    setMissing(built.missing);
    if (built.missing.length > 0) return;
    p.onAnswer?.(built.answer);
  };
  const visibleFields = buttons ? [] : p.fields;
  const hasFields = p.fields.length > 0;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset brings its own border and legend layout
    <div className="cb-hcard" data-part="question-block" role="group" aria-label={p.title}>
      <div className="cb-hcard-title" data-part="question-title">
        {p.title}
      </div>
      {p.body ? (
        <figure className="cb-hcard-reason" data-part="question-body">
          <blockquote className="cb-hcard-reason-text">{p.body}</blockquote>
        </figure>
      ) : null}
      {link ? (
        <a
          className="cb-q-url"
          data-part="question-url"
          href={link}
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => setOpened(true)}
        >
          <Icon name="external-link" size={14} />
          <span>{link}</span>
        </a>
      ) : null}
      {visibleFields.map((f) => (
        <QuestionFieldItem
          key={f.key}
          field={f}
          single={single}
          draft={draft}
          setDraft={setDraft}
          busy={busy}
          err={missing.includes(f.key)}
        />
      ))}
      {/* more than two choice buttons stack in a column at compact (conversation-page.css) */}
      <div className="cb-hcard-actions" data-stack={stackActions(buttons?.choices?.length ?? 0)}>
        {link ? (
          <a
            className="cb-btn"
            data-part="button"
            data-variant={opened && !hasFields ? "default" : "primary"}
            data-density="default"
            href={link}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => setOpened(true)}
          >
            <span className="cb-btn-body">
              <Icon name="external-link" size={14} />
              {t("hitl.openLink")}
            </span>
          </a>
        ) : null}
        <QuestionPrimaryAction
          buttons={buttons}
          hasFields={hasFields}
          link={link}
          opened={opened}
          busy={busy}
          onSubmit={submit}
          onAnswer={p.onAnswer}
        />
        {p.action ? (
          <Button variant="ghost" disabled={busy} onClick={p.action.onClick}>
            {p.action.icon ? <Icon name={p.action.icon} size={14} /> : null}
            {p.action.label}
          </Button>
        ) : null}
        {p.onSkip ? (
          <Button disabled={busy} onClick={p.onSkip}>
            {t("hitl.skip")}
          </Button>
        ) : null}
        {link ? (
          <span className="cb-hcard-note" data-part="card-note">
            {t("hitl.urlNote")}
          </span>
        ) : null}
      </div>
    </div>
  );
}
