// A module with both a runtime export and an erased type.
"use client";

export type Filter = { search: string };
export const clientQuery = () => "client";
