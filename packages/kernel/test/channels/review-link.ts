/** Only a link card can represent a pending interactive decision. */
export function reviewLink(sent: { message: { cards?: readonly unknown[] } } | undefined) {
  const card = sent?.message.cards?.[0] as { kind?: string; url?: string } | undefined;
  if (card?.kind !== "bind" || !card.url) return undefined;
  const url = new URL(card.url);
  for (const kind of ["approval", "question"] as const) {
    const id = url.searchParams.get(kind);
    if (id) return { kind, id, url: card.url };
  }
  return undefined;
}

export function reviewId(sent: Parameters<typeof reviewLink>[0]) {
  const review = reviewLink(sent);
  if (!review) throw new Error("Expected a link to a pending decision");
  return review.id;
}
