// The baseline allows one unmarked reference here; two are present, so both are reported.
export const one = (a: AbortSignal) => AbortSignal.any([a]); // expect: abort-any
export const two = (a: AbortSignal) => AbortSignal.any([a]); // expect: abort-any
