/** Refuses to run row-lock helpers outside the caller's transaction. */
export function assertInTransaction(db: { readonly isTransaction: boolean }, what: string): void {
  if (!db.isTransaction) throw new Error(`${what} need a transaction`);
}
