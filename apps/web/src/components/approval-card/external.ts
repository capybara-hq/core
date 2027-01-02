import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { useTranslations } from "next-intl";
import type { ExternalRequestOption, ExternalReview } from "../../lib/external-event-types";
import { catchUpEvents } from "../../lib/query/conversation";
import { externalReviewQuery } from "../../lib/query/external-review";
import type { ExternalRequestItem } from "../../lib/timeline";
import { useApprovalResume } from "./resume";

type Translator = ReturnType<typeof useTranslations<"chat.external">>;

export function scopeOf(review: ExternalReview | undefined, option: ExternalRequestOption) {
  const scope = review?.scopes?.[option.id];
  const decision = option.answer?.decision;
  if (decision === "allow-session" && scope === "session") return scope;
  if (decision === "allow" && (scope === "once" || scope === "turn")) return scope;
  return undefined;
}

function omission(t: Translator, field: string) {
  switch (field) {
    case "command":
    case "cwd":
    case "target":
    case "diff":
    case "scope":
      return t(`review.${field}`);
    default:
      return t("review.unknown", { field });
  }
}

export function reviewWarning(
  t: Translator,
  locale: string,
  item: ExternalRequestItem,
  once: boolean,
  agent: string,
) {
  const review = item.review;
  switch (review?.reason) {
    case "capture_failed":
    case "truncated":
    case "too_large": {
      const action = t(
        item.options.some((o) => o.answer?.decision === "deny") ? "review.reject" : "review.cancel",
      );
      if (review.reason === "too_large" && item.title === "Allow these file changes?")
        return t("review.changesTooLong", { action });
      return t(`review.${review.reason}`, { action });
    }
  }
  if (!review?.complete || !review.digest || review.reason !== null || item.readOnly)
    return t("review.unavailable");
  if (!Array.isArray(review.missing) || !review.missing.length) return;
  const fields = new Intl.ListFormat(locale).format(
    review.missing.map((field) => omission(t, field)),
  );
  return t(once ? "review.missing" : "review.missingNoGrant", { agent, fields });
}

export function useExternalReview(
  orgId: string,
  conversationId: string,
  item: ExternalRequestItem,
  pending: boolean,
) {
  const client = useQueryClient();
  const { review } = item;
  const enabled = !!(
    pending &&
    item.localApproval !== false &&
    !item.readOnly &&
    item.seq &&
    review?.complete === true &&
    review.digest &&
    review.reason === null
  );
  const query = externalReviewQuery(orgId, conversationId, item, enabled);
  const read = useQuery({
    ...query,
    enabled,
    gcTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });
  const resume = useApprovalResume(
    pending ? item.requestId : undefined,
    () =>
      Promise.all([
        catchUpEvents(client, orgId, conversationId),
        enabled && read.refetch({ throwOnError: true }),
      ]),
    () => void client.cancelQueries({ queryKey: query.queryKey }),
  );
  const data =
    enabled && read.isSuccess && !read.isFetching && read.isFetchedAfterMount
      ? read.data
      : undefined;
  function offered(o: ExternalRequestOption) {
    if (item.localApproval === false || o.answer?.decision === "choice") return true;
    if (o.answer?.decision === "deny" || o.answer?.decision === "cancel") return true;
    const scope = scopeOf(review, o);
    if (!scope || (review?.missing?.length && scope !== "once")) return false;
    return !!data?.options.some((x) => x.id === o.id && x.answer?.decision === o.answer?.decision);
  }
  return {
    data,
    options: item.options.filter(offered),
    refresh: () => {
      if (enabled) void read.refetch();
    },
    blocked: resume.blocked,
    status: resume.blocked ? { loading: resume.checking, retry: resume.check } : undefined,
    detailStatus:
      enabled && !data ? { loading: read.isFetching, retry: () => void read.refetch() } : undefined,
  };
}
