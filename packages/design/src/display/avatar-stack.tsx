import { useDesignT } from "../provider";
import { Avatar, type AvatarValue } from "./avatar";

/** One member of an {@link AvatarStack}: a person (a circle) or an agent (a square, presets too). */
export type AvatarStackItem = {
  kind: "person" | "agent";
  name: string;
  /** A person's image, an agent's preset or image; `null` or none: the name's initial. */
  avatar?: AvatarValue;
};

/** The sizes of a stack: 16 in lines and board cards, 24 in a card's foot. */
export type AvatarStackSize = 16 | 24;

/**
 * Overlapping avatars of the people and agents on something (spec §6.70): people as circles,
 * agents as squares (their presets too), in the given order, each overlapping the one before by a
 * quarter of its size with a 1 px ring of the ground it sits on; past `max` the rest are one
 * `+N` tile. The stack is one image for assistive tech, named by the names it shows and the
 * count it folds.
 */
export function AvatarStack({
  items,
  size = 16,
  max = 4,
  label,
}: {
  items: AvatarStackItem[];
  size?: AvatarStackSize;
  /** The most avatars drawn; the rest fold into `+N` (a stack of exactly max + 1 shows them all). */
  max?: number;
  /** The accessible name (default: the names, then how many more). */
  label?: string;
}) {
  const t = useDesignT();
  const fits = items.length <= max + 1;
  const shown = fits ? items : items.slice(0, Math.max(1, max));
  const more = items.length - shown.length;
  const names = shown.map((i) => i.name).join(t("avatarStack.joiner"));
  const name =
    label ??
    (more > 0 ? `${names}${t("avatarStack.moreLabel").replace("{n}", String(more))}` : names);
  if (items.length === 0) return null;
  return (
    <span
      className="cb-avatar-stack"
      data-part="avatar-stack"
      data-size={String(size)}
      role="img"
      aria-label={name}
      title={name}
    >
      {shown.map((i, n) => (
        <Avatar
          // biome-ignore lint/suspicious/noArrayIndexKey: two members may share a name
          key={n}
          value={i.avatar ?? null}
          name={i.name}
          size={size}
          shape={i.kind === "person" ? "circle" : "square"}
        />
      ))}
      {more > 0 ? (
        <span className="cb-avatar-stack-more" data-part="avatar-stack-more" aria-hidden="true">
          {t("avatarStack.more").replace("{n}", String(more))}
        </span>
      ) : null}
    </span>
  );
}
