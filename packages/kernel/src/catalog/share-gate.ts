/**
 * The share gate (P3-1): a platform item, or an org-owned one its owner made shareable. Closed:
 * the item is never shown, requestable or associable outside its owner (orgs already associated
 * keep it).
 */
export function shareGate(row: { owner_org_id: string | null; shareable: boolean }): boolean {
  return row.owner_org_id === null || row.shareable;
}
