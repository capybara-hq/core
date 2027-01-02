import { activationKeys, guardActivation } from "../controls/activation";
import { Spinner } from "../conversation/prose";
import { useDesignT } from "../provider";
import { isTouchPointer } from "../shell/pointer";
import {
  ContextRing,
  HitArea,
  StopMark,
  ToolGlyph,
  WorkspaceAvatar,
  WorkspaceIcon,
} from "./glyphs";
import { WorkspaceMenu } from "./overlays";
import type { WorkspaceComposerChip, WorkspaceComposerProps } from "./types";

function ExtrasChip({ chip }: { chip: WorkspaceComposerChip }) {
  if (!chip.onClick && !chip.menuItems?.length)
    return (
      <span data-part="chip" className="cb-ws-chip" data-static="true">
        {chip.icon && <WorkspaceIcon name={chip.icon} size={14} />}
        {chip.id === "computer" ? <span className="cb-ws-cut">{chip.label}</span> : chip.label}
      </span>
    );
  const button = (
    <button
      type="button"
      data-part="chip"
      data-connectors={chip.id === "connectors" || undefined}
      className={chip.hideOnCompact ? "cb-ws-chip cb-ws-hide" : "cb-ws-chip"}
      onKeyDownCapture={guardActivation}
      onClick={chip.menuItems ? undefined : chip.onClick}
    >
      <HitArea />
      {chip.avatar !== undefined ? (
        <WorkspaceAvatar avatar={chip.avatar} name={chip.label} size={14} />
      ) : null}
      {chip.tool ? <ToolGlyph tool={chip.tool} colored /> : null}
      {chip.icon ? <WorkspaceIcon name={chip.icon} size={14} /> : null}
      {chip.id === "connectors" || chip.id === "where" ? (
        <span className="cb-ws-cut">{chip.label}</span>
      ) : (
        chip.label
      )}
    </button>
  );

  if (chip.menuItems && chip.menuItems.length > 0) {
    return <WorkspaceMenu items={chip.menuItems} label={chip.label} trigger={button} />;
  }
  return button;
}

function ModelChip({
  model,
  noModel,
}: {
  model: WorkspaceComposerProps["model"];
  noModel?: boolean;
}) {
  const t = useDesignT();

  if (noModel || !model) {
    return (
      <span data-part="chip" className="cb-ws-chip" data-static="true">
        {t("ws.composer.noModel")}
      </span>
    );
  }

  const button = (
    <button
      type="button"
      data-part="chip"
      className="cb-ws-chip"
      disabled={model.locked}
      onKeyDownCapture={guardActivation}
    >
      <HitArea />
      {model.tool ? <ToolGlyph tool={model.tool} colored /> : null}
      <span className="cb-ws-cut cb-ws-chip-ink">{model.label}</span>
      {model.effort ? <span className="cb-ws-t3 cb-ws-hide">{model.effort}</span> : null}
      {model.locked ? null : <WorkspaceIcon name="chevron-down" size={14} />}
    </button>
  );

  if (!model.locked && model.menuItems && model.menuItems.length > 0) {
    return (
      <WorkspaceMenu
        items={model.menuItems}
        effortHeading={t("ws.composer.effortHeading")}
        effortChoices={model.effortChoices}
        label={t("ws.composer.modelHeading")}
        trigger={button}
      />
    );
  }
  return button;
}

/** Shared V2 composer used by both home and conversation thread views. */
export function WorkspaceComposer({
  value,
  onChange,
  placeholder,
  inputRef,
  onSend,
  onStop,
  running = false,
  stopping = false,
  sendDisabled = false,
  addMenu,
  attachments,
  hasFiles,
  modeLabel,
  modeMenu,
  model,
  noModel = false,
  extras,
  contextPercent,
}: WorkspaceComposerProps) {
  const t = useDesignT();
  const hasDraft = hasFiles || value.trim().length > 0;
  const stopMode = running && !hasDraft;
  const stopIcon = stopping ? <Spinner /> : <StopMark />;
  const stopLabel = stopping ? t("background.stopping") : t("ws.composer.stop");
  const canSend = hasDraft && !sendDisabled && !stopping;
  const ready = stopMode || canSend;

  return (
    <div className="cb-ws-dock">
      <div className="cb-ws-col">
        <div data-part="composer" className="cb-ws-comp">
          <div data-part="composer-field" className="cb-ws-field">
            {attachments}
            <textarea
              ref={inputRef}
              data-part="composer-input"
              className="cb-ws-input"
              aria-label={t("ws.composer.inputLabel")}
              placeholder={placeholder}
              value={value}
              onChange={(e) => onChange(e.target.value)}
              {...activationKeys}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !isTouchPointer()) {
                  e.preventDefault();
                  if (canSend) onSend();
                }
              }}
            />
            <div data-part="composer-bar" className="cb-ws-ctl">
              {addMenu && addMenu.length > 0 ? (
                <WorkspaceMenu
                  items={addMenu}
                  label={t("ws.composer.add")}
                  trigger={
                    <button
                      type="button"
                      data-part="icon-button"
                      className="cb-ws-ib"
                      aria-label={t("ws.composer.add")}
                      title={t("ws.composer.add")}
                      onKeyDownCapture={guardActivation}
                    >
                      <WorkspaceIcon name="plus" size={16} />
                      <HitArea />
                    </button>
                  }
                />
              ) : null}

              <WorkspaceMenu
                items={modeMenu}
                label={t("ws.composer.permission")}
                trigger={
                  <button
                    type="button"
                    data-part="chip"
                    className="cb-ws-chip"
                    disabled={!modeMenu.length}
                    title={t("ws.composer.permission")}
                    aria-label={`${t("ws.composer.permission")} · ${modeLabel}`}
                    onKeyDownCapture={guardActivation}
                  >
                    <HitArea />
                    <WorkspaceIcon name="admin" size={14} />
                    <span className="cb-ws-hide">{modeLabel}</span>
                  </button>
                }
              />

              <span className="cb-ws-sp" />

              <ModelChip model={model} noModel={noModel} />

              {running && hasDraft && onStop ? (
                <button
                  type="button"
                  data-part="icon-button"
                  className="cb-ws-ib"
                  disabled={stopping}
                  aria-label={stopLabel}
                  title={stopLabel}
                  onKeyDownCapture={guardActivation}
                  onClick={onStop}
                >
                  {stopIcon}
                  <HitArea />
                </button>
              ) : null}

              <button
                type="button"
                data-part="send"
                className="cb-ws-send"
                data-ready={ready ? "true" : undefined}
                disabled={stopping || (!stopMode && sendDisabled)}
                aria-label={stopMode ? stopLabel : t("ws.composer.send")}
                onKeyDownCapture={guardActivation}
                onClick={() => {
                  if (stopMode) onStop?.();
                  else if (canSend) onSend();
                }}
              >
                {stopMode ? stopIcon : <WorkspaceIcon name="arrow-up" size={16} />}
                <HitArea />
              </button>
            </div>
          </div>

          <div data-part="composer-extras" className="cb-ws-strip">
            {extras.map((chip) => (
              <ExtrasChip key={chip.id} chip={chip} />
            ))}
            <span className="cb-ws-sp" />
            {contextPercent !== undefined ? (
              <span data-part="context" className="cb-ws-ctx" title={t("ws.composer.context")}>
                <ContextRing percent={contextPercent} />
                {contextPercent}%
              </span>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
