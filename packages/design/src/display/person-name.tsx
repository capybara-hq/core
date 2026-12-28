import { useId } from "react";
import { Popover } from "../overlays/menus";
import { Avatar } from "./avatar";

/**
 * A person as the design components take one: the name and the avatar route (null: the initial).
 * `initialFrom` is the name the initial is drawn from when the label is not the person's name (the
 * viewer shown as "You" keeps their own initial).
 */
export type PersonLike = { name: string; avatarUrl: string | null; initialFrom?: string };

/**
 * PersonName (spec §6.50): a person as a circle avatar and the name on one line that never wraps;
 * the name is ellipsized (full text in `title`), the optional `secondary` follows it in `muted`.
 * `avatarUrl` null draws the initial of `initialFrom`, else of `name`.
 */
export function PersonName({
  name,
  avatarUrl,
  size,
  secondary,
  details,
  initialFrom,
}: {
  name: string;
  avatarUrl: string | null;
  size: 16 | 24;
  secondary?: string;
  /** Opt in only when the name is not inside another control. Never fetch extra account data. */
  details?: { email: string | null; showEmail?: boolean };
  /** The person's own name when `name` is a replacement word ("You"): the initial comes from it. */
  initialFrom?: string | undefined;
}) {
  const id = useId();
  const address = details?.showEmail ? details.email : null;
  const label = (
    <span className="cb-person-name" data-part="person-name" data-size={String(size)}>
      <Avatar
        shape="circle"
        size={size}
        name={initialFrom ?? name}
        value={avatarUrl ? { kind: "image", src: avatarUrl } : null}
      />
      <span className="cb-person-name-text" data-part="person-name-text" title={name}>
        {name}
      </span>
      {secondary ? (
        <span className="cb-person-name-secondary" data-part="person-name-secondary">
          {secondary}
        </span>
      ) : null}
      {address ? (
        <span id={`${id}-address`} className="cb-person-address">
          {address}
        </span>
      ) : null}
    </span>
  );
  if (!details) return label;
  const emailId = details.email ? `${id}-email` : undefined;
  return (
    <Popover
      part="person-details"
      labelledBy={id}
      {...(emailId ? { describedBy: emailId } : {})}
      trigger={
        <button
          type="button"
          className="cb-person-trigger"
          aria-describedby={address ? `${id}-address` : undefined}
          aria-label={secondary ? `${name} ${secondary}` : name}
        >
          {label}
        </button>
      }
    >
      <div id={id}>
        {name}
        {secondary ? ` ${secondary}` : null}
      </div>
      {details.email ? <div id={emailId}>{details.email}</div> : null}
    </Popover>
  );
}
