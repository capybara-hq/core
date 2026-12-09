export function marked(a: AbortSignal, b: AbortSignal) {
  // abort-any(short):
  return AbortSignal.any([a, b]);
}

export function unknownClass(a: AbortSignal) {
  // abort-any(cheap): both sources end with this request
  return AbortSignal.any([a]);
}

// abort-any(rare): this marker has nothing under it any more
export const nothing = 1;

export function above(a: AbortSignal) {
  // abort-any(short): one marker covers only the next statement
  const first = AbortSignal.any([a]);
  const second = AbortSignal.any([a]); // expect: abort-any
  return [first, second];
}
