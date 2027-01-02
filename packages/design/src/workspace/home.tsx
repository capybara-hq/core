import type { KeyboardEvent } from "react";
import { guardActivation, guardRowActivation } from "../controls/activation";
import { WorkspaceComposer } from "./composer";
import { HitArea, ToolGlyph, WorkspaceIcon } from "./glyphs";
import type { WorkspaceHomeProps } from "./types";

function activateItem(event: KeyboardEvent<HTMLElement>, onSelect: () => void) {
  if (event.target !== event.currentTarget) return;
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    onSelect();
  }
}

/** Shared V2 home surface for new-chat, first-time onboarding, and no-model states. */
export function WorkspaceHome({
  pending,
  greeting,
  showLake = true,
  composer,
  modelNotice,
  extraNotice,
  recentTitle,
  recentItems,
  onboardingCards,
}: WorkspaceHomeProps) {
  return (
    <>
      {showLake ? <div data-part="lake" className="cb-ws-lake" /> : null}
      <div data-part="greeting" className="cb-ws-home">
        {pending ? (
          <div className="cb-ws-col">{pending}</div>
        ) : (
          <h1 data-part="heading">{greeting}</h1>
        )}
        <WorkspaceComposer {...composer} />
        {modelNotice ? <WorkspaceNotice modelNotice={modelNotice} /> : null}
        {extraNotice && <WorkspaceNotice modelNotice={extraNotice} />}
        <div className="cb-ws-col">
          <div className="cb-ws-rec">
            {!pending && recentItems && recentItems.length > 0 ? (
              <>
                {recentTitle ? (
                  <div data-part="section-title" className="cb-ws-h2">
                    {recentTitle}
                  </div>
                ) : null}
                {recentItems.map((item) => (
                  // biome-ignore lint/a11y/useSemanticElements: V2 item-row matches approved div[role=button] reference
                  <div
                    key={item.id}
                    data-part="item-row"
                    className="cb-ws-rr"
                    role="button"
                    tabIndex={0}
                    onKeyDownCapture={guardRowActivation}
                    onKeyDown={(e) => activateItem(e, item.onSelect)}
                    onClick={item.onSelect}
                  >
                    {item.tool ? (
                      <ToolGlyph tool={item.tool} colored={Boolean(item.colored)} />
                    ) : (
                      <WorkspaceIcon name={item.icon ?? "channel"} size={16} />
                    )}
                    <span className="cb-ws-cut">{item.title}</span>
                    <span className="cb-ws-sp" />
                    <span className="cb-ws-t3">{item.meta}</span>
                  </div>
                ))}
              </>
            ) : null}
            {!pending && onboardingCards && onboardingCards.length > 0 ? (
              <div className="cb-ws-grid-three">
                {onboardingCards.map((card) => (
                  // biome-ignore lint/a11y/useSemanticElements: V2 onboarding card matches approved div[role=button] reference
                  <div
                    key={card.id}
                    data-part="card"
                    className="cb-ws-ec"
                    role="button"
                    tabIndex={0}
                    onKeyDownCapture={guardRowActivation}
                    onKeyDown={(e) => activateItem(e, card.onSelect)}
                    onClick={card.onSelect}
                  >
                    <b>{card.title}</b>
                    <span className="cb-ws-t3">{card.description}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </>
  );
}

export function WorkspaceNotice({
  modelNotice,
}: {
  modelNotice: NonNullable<WorkspaceHomeProps["modelNotice"]>;
}) {
  return (
    <div className="cb-ws-col">
      <div data-part="model-notice" data-retry-text={modelNotice.retryText} className="cb-ws-tip">
        <WorkspaceIcon name="triangle-alert" size={14} />
        <span className="cb-ws-sp">{modelNotice.message}</span>
        {modelNotice.actionLabel && modelNotice.onAction ? (
          <button
            type="button"
            data-part="button"
            className="cb-ws-btn"
            onKeyDownCapture={guardActivation}
            onClick={modelNotice.onAction}
          >
            {modelNotice.actionLabel}
            <HitArea />
          </button>
        ) : null}
      </div>
    </div>
  );
}
