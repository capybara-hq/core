/** Known unscoped query shapes mapped to the test files that observed them. */
export type ScopeBaseline = Readonly<Record<string, readonly string[]>>;

export function scopeExceptionKeys(baseline: ScopeBaseline): string[] {
  return Object.entries(baseline).flatMap(([query, files]) =>
    files.map((file) => `${file}|${query}`),
  );
}

export function addedScopeExceptions(base: ScopeBaseline, current: ScopeBaseline): string[] {
  const before = new Set(scopeExceptionKeys(base));
  return scopeExceptionKeys(current).filter((key) => !before.delete(key));
}

export function unusedScopeExceptions(current: ScopeBaseline, hits: ReadonlySet<string>): string[] {
  return scopeExceptionKeys(current).filter((key) => !hits.has(key));
}
