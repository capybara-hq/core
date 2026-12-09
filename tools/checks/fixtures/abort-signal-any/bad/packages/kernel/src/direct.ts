// A file with no baseline entry: every unmarked reference is reported.
export function call(a: AbortSignal, b: AbortSignal) {
  return AbortSignal.any([a, b]); // expect: abort-any
}

export function bracket(a: AbortSignal) {
  return AbortSignal["any"]([a]); // expect: abort-any
}

const Signals = AbortSignal;
export const aliased = (a: AbortSignal) => Signals.any([a]); // expect: abort-any

const { any } = AbortSignal; // expect: abort-any
const { any: renamed } = Signals; // expect: abort-any
export const reference = AbortSignal.any; // expect: abort-any
export { any, renamed };
