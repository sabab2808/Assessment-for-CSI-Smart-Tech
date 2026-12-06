/**
 * The audit log's hash chain, shared by every store so a row hashes the same wherever it is kept.
 * Each row's hash covers the previous row's hash and the row's own fields, so editing, inserting
 * or removing any row breaks every hash after it.
 */
export const GENESIS = "GENESIS";

/** The exact text that is hashed for one row: previous hash and fields, null as empty, joined by "|". */
export const chainInput = (prev: string, fields: readonly unknown[]): string =>
  [prev, ...fields].map((f) => (f == null ? "" : String(f))).join("|");
