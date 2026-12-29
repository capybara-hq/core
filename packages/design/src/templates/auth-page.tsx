import type { ReactNode } from "react";
import { Dither, Logo } from "../display/index";
import { SkeletonBox, SkeletonGroup, SkeletonText } from "../display/skeleton";
import { Icon, type IconName } from "../icons/index";
import { Card, Stack, Text } from "../layout/index";
import { useBrand, useDesignT } from "../provider";
import { PreferenceBar, type PreferenceBarProps } from "../shell/preference-bar";
import { type FieldShape, LoadingFields } from "./frame";

export type AuthResultTone = "success" | "neutral" | "danger";

export interface AuthPageResult {
  tone: AuthResultTone;
}

const RESULT_ICON: Record<AuthResultTone, IconName> = {
  success: "circle-check",
  neutral: "circle-x",
  danger: "circle-alert",
};

/**
 * T10 auth: no shell, a centered 400-wide card between two dither columns (Dither is used only
 * here), the optional `footer` under the card. `preferences` (language and theme) sit in the
 * bottom-right corner, just inside the right dither column.
 *
 * `result` switches the card to its centered outcome form: a status icon (`success` ->
 * `circle-check` in `ok`, `neutral` -> `circle-x` in `muted`, `danger` -> `circle-alert` in
 * `fail`) above the centered title and subtitle, with `children` placed in a full-width action
 * stack (gap 8, buttons spanning the card width).
 *
 * `loading` keeps the frame, the dither columns, the logo and the card, with what the page knows
 * (the title, the subtitle) real, and draws `fields` field placeholders and the prominent submit
 * button's box in the card in place of `children` (one busy announcement).
 * A title the page does not know yet (an empty string) is a bar. The loaded card's other parts:
 * `subtitle: true` is a subtitle slot (a muted `body` line, 70%) for a subtitle that comes with the
 * data; `note` is static content the page shows for real after the fields (a warning card);
 * `buttons` is how many prominent button boxes the card ends with (default 1), in a gap-8 stack
 * that opens with `hint` (a static muted prose line the page shows above them) when given.
 */
export function AuthPage({
  title,
  subtitle,
  footer,
  preferences,
  result,
  loading,
  children,
}: {
  title: string;
  subtitle?: string;
  footer?: ReactNode;
  preferences?: PreferenceBarProps;
  result?: AuthPageResult;
  loading?: {
    fields: number | FieldShape[];
    /** The subtitle comes with the data: a slot where it will be. */
    subtitle?: boolean;
    /** Static content the page shows for real after the fields. */
    note?: ReactNode;
    /** Prominent button boxes the card ends with (default 1). */
    buttons?: number;
    /** A static muted prose line above the buttons, in their stack. */
    hint?: string;
  };
  children?: ReactNode;
}) {
  const t = useDesignT();
  // A theme may turn the dither columns off (theme brand coverage §3): the columns stay as empty
  // spacers, so the card keeps its place and width and the preferences keep their corner.
  const dither = useBrand()?.decoration !== "none";
  const resultTone = loading ? undefined : result?.tone;
  const page = (
    <>
      <div className="cb-auth-side" data-side="left">
        {dither ? <Dither side="left" /> : null}
      </div>
      <main className="cb-auth-main">
        <div className="cb-auth-logo">
          <Logo scale={6} wordmark />
        </div>
        <div className="cb-auth-card" data-part="auth-card" data-result={resultTone}>
          <Card>
            <div className="cb-auth-head">
              {resultTone ? (
                <div
                  className="cb-auth-result-icon"
                  data-part="auth-result-icon"
                  data-tone={resultTone}
                >
                  <Icon name={RESULT_ICON[resultTone]} size={16} />
                </div>
              ) : null}
              {loading && title === "" ? (
                <SkeletonText width="45%" size="title" />
              ) : (
                <Text variant="h1" as="h1">
                  {title}
                </Text>
              )}
              {subtitle ? <Text tone="muted">{subtitle}</Text> : null}
              {!subtitle && loading?.subtitle ? <SkeletonText width="70%" /> : null}
            </div>
            <AuthCardBody loading={loading} resultTone={resultTone}>
              {children}
            </AuthCardBody>
          </Card>
        </div>
        {footer ? <div className="cb-auth-footer">{footer}</div> : null}
      </main>
      {preferences ? (
        <div className="cb-auth-prefs">
          <PreferenceBar {...preferences} />
        </div>
      ) : null}
      <div className="cb-auth-side" data-side="right">
        {dither ? <Dither side="right" seed={2} /> : null}
      </div>
    </>
  );
  return (
    <div
      className="cb-template cb-auth"
      data-template="AuthPage"
      data-decoration={dither ? undefined : "none"}
    >
      {loading ? <SkeletonGroup label={title || t("table.loading")}>{page}</SkeletonGroup> : page}
    </div>
  );
}

function AuthCardBody({
  loading,
  resultTone,
  children,
}: {
  loading?:
    | {
        fields: number | FieldShape[];
        subtitle?: boolean;
        note?: ReactNode;
        hint?: string;
        buttons?: number;
      }
    | undefined;
  resultTone?: AuthResultTone | undefined;
  children?: ReactNode;
}) {
  if (loading) {
    return (
      <Stack gap={16}>
        <LoadingFields fields={loading.fields} />
        {loading.note ?? null}
        <Stack gap={8}>
          {loading.hint !== undefined ? (
            <Text variant="prose" tone="muted">
              {loading.hint}
            </Text>
          ) : null}
          {Array.from({ length: Math.max(0, loading.buttons ?? 1) }, (_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are positional
            <SkeletonBox key={i} part="prominent" />
          ))}
        </Stack>
      </Stack>
    );
  }
  if (resultTone) {
    if (!children) return null;
    return (
      <div className="cb-auth-actions" data-part="auth-actions">
        {children}
      </div>
    );
  }
  return <>{children}</>;
}
