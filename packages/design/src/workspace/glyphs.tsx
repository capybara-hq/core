import { useState } from "react";
import { type AvatarValue, useDarkImage } from "../display/avatar";
import { AVATAR_PRESETS, type PresetId } from "../display/avatar-presets";
import { initialOf } from "../display/initial";
import { bitmapCells, CAPYBARA_BITMAP } from "../display/logo";
import { Icon } from "../icons/icon";
import { useDesignT } from "../provider";
import type {
  WorkspaceActivityStatus,
  WorkspaceAvatarSource,
  WorkspaceIconName,
  WorkspaceToolKind,
} from "./types";

const LOGO_PATH = bitmapCells(CAPYBARA_BITMAP, 1);

const CC_RAYS = [0, 1, 2, 3, 4].map((index) => {
  const angle = (index * Math.PI) / 5 + 0.3;
  const x = Math.cos(angle) * 5.6;
  const y = Math.sin(angle) * 5.6;
  return `M${8 - x} ${8 - y}L${8 + x} ${8 + y}`;
});

/** Transparent touch-target extension for compact/coarse pointers (spec §9.10). */
export function HitArea() {
  return <span data-hit="" aria-hidden="true" />;
}

const SIZE_CLASS: Record<12 | 14 | 16, string> = {
  12: " cb-ws-xs",
  14: " cb-ws-s",
  16: "",
};

/** Line icon reusing the design icon set with V2 stroke weight and no extra data-part. */
export function WorkspaceIcon({
  name,
  size = 16,
  className,
}: {
  name: WorkspaceIconName;
  size?: 12 | 14 | 16;
  className?: string;
}) {
  const classes = `cb-ws-icon${SIZE_CLASS[size]}${className ? ` ${className}` : ""}`;
  if (name === "folder-dashed") {
    return (
      <Icon
        name="folder"
        size={size}
        part={null}
        strokeWidth={1.75}
        strokeDasharray="3 3.2"
        className={classes}
      />
    );
  }
  return <Icon name={name} size={size} part={null} strokeWidth={1.75} className={classes} />;
}

/** Brand pixel mark from the shared capybara bitmap. */
export function WorkspaceBrandMark() {
  return (
    <svg
      className="cb-ws-logo"
      viewBox="0 0 14 10"
      shapeRendering="crispEdges"
      aria-hidden="true"
      focusable="false"
    >
      <path d={LOGO_PATH} />
    </svg>
  );
}

function normalizeAvatar(
  source: WorkspaceAvatarSource | undefined,
  preset: PresetId | undefined,
): AvatarValue {
  if (typeof source === "string") return { kind: "preset", id: source };
  if (source !== undefined) return source;
  return preset ? { kind: "preset", id: preset } : null;
}

/** Preset, uploaded image, or initial-fallback avatar matching V2 geometry. */
export function WorkspaceAvatar({
  avatar,
  preset,
  name = "",
  size,
}: {
  avatar?: WorkspaceAvatarSource | undefined;
  preset?: PresetId | undefined;
  name?: string | undefined;
  size: number;
}) {
  const value = normalizeAvatar(avatar, preset);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const darkSrc = value?.kind === "image" ? value.darkSrc : undefined;
  const dark = useDarkImage(darkSrc);

  if (value?.kind === "preset") {
    const art = AVATAR_PRESETS[value.id];
    const entries = Object.entries(art.palette);
    return (
      <svg
        data-part="avatar"
        className="cb-ws-av"
        width={size}
        height={size}
        viewBox="-1 -1 14 14"
        shapeRendering="crispEdges"
        style={{ background: `var(--cb-${art.ground})` }}
        aria-hidden="true"
        focusable="false"
      >
        {entries.map(([cell, color]) => (
          <path key={cell} fill={`var(--cb-${color})`} d={bitmapCells(art.bitmap, 1, 0, cell)} />
        ))}
      </svg>
    );
  }

  let imageSrc: string | undefined;
  if (value?.kind === "image") {
    imageSrc = dark && darkSrc ? darkSrc : value.src;
  }
  if (imageSrc && failedSrc !== imageSrc) {
    return (
      <img
        data-part="avatar"
        className="cb-ws-av cb-ws-av-img"
        width={size}
        height={size}
        src={imageSrc}
        alt=""
        referrerPolicy="no-referrer"
        aria-hidden="true"
        onError={() => setFailedSrc(imageSrc)}
      />
    );
  }

  return (
    <span
      data-part="avatar"
      className="cb-ws-av cb-ws-av-initial"
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {initialOf(name)}
    </span>
  );
}

/** Local tool glyph for Codex or Claude Code. */
export function ToolGlyph({
  tool,
  colored = false,
}: {
  tool: WorkspaceToolKind;
  colored?: boolean;
}) {
  if (tool === "cc") {
    return (
      <svg
        className="cb-ws-g"
        data-tool="cc"
        data-colored={colored ? "true" : undefined}
        viewBox="0 0 16 16"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        aria-hidden="true"
        focusable="false"
      >
        {CC_RAYS.map((d) => (
          <path key={d} d={d} />
        ))}
      </svg>
    );
  }
  return (
    <svg
      className="cb-ws-g"
      data-tool="codex"
      data-colored={colored ? "true" : undefined}
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="1.5" y="2" width="13" height="12" rx="4" fill="currentColor" />
      <path
        d="M5 6l2 2-2 2M8.6 10.2h2.4"
        stroke="var(--cb-sidebar)"
        strokeWidth="1.4"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Animated working wave (pauses cleanly under prefers-reduced-motion). */
export function WorkingMark() {
  const t = useDesignT();
  return (
    <span data-part="working" className="cb-ws-wave" role="img" aria-label={t("ws.status.working")}>
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}

/** Waiting indicator dot. */
export function WaitingMark() {
  const t = useDesignT();
  return (
    <span
      data-part="waiting"
      className="cb-ws-dot"
      role="img"
      aria-label={t("ws.status.waiting")}
    />
  );
}

/** Status mark rendered in sidebar rows and notices. */
export function ActivityMark({ status }: { status: WorkspaceActivityStatus }) {
  const t = useDesignT();
  if (status === "run") return <WorkingMark />;
  if (status === "wait") return <WaitingMark />;
  if (status === "done") {
    return (
      <span className="cb-ws-ok">
        <WorkspaceIcon name="check" size={14} />
      </span>
    );
  }
  if (status === "queue") return <WorkspaceIcon name="clock-3" size={14} />;
  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: V2 reference uses span with aria-label and no role
    <span
      data-part="offline"
      className="cb-ws-t3"
      title={t("ws.row.offline")}
      aria-label={t("ws.row.offline")}
    >
      <WorkspaceIcon name="laptop" size={14} />
    </span>
  );
}

/** Context usage progress ring (14 × 14). */
export function ContextRing({ percent }: { percent: number }) {
  return (
    <svg className="cb-ws-ring" viewBox="0 0 14 14" aria-hidden="true" focusable="false">
      <circle cx="7" cy="7" r="5.5" />
      <circle
        className="cb-ws-ring-v"
        cx="7"
        cy="7"
        r="5.5"
        pathLength={100}
        strokeDasharray={`${percent} 100`}
      />
    </svg>
  );
}

/** Stop square glyph used inside the composer send/stop button. */
export function StopMark() {
  return (
    <svg width="10" height="10" aria-hidden="true" focusable="false">
      <rect width="10" height="10" rx="2" fill="currentColor" />
    </svg>
  );
}
