/** Only a link card can represent a pending interactive decision. */
export function reviewLink(sent: { message: { cards?: readonly unknown[] } } | undefined) {
  const card = sent?.message.cards?.[0] as { kind?: string; url?: string } | undefined;
  if (card?.kind !== "bind" || !card.url) return undefined;
  const url = new URL(card.url);
  const id = url.searchParams.get("approval");
  return id ? { kind: "approval" as const, id, url: card.url } : undefined;
}

export function reviewId(sent: Parameters<typeof reviewLink>[0]) {
  const review = reviewLink(sent);
  if (!review) throw new Error("Expected a link to a pending decision");
  return review.id;
}
