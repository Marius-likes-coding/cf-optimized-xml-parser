/**
 * Bench entry for the serializer (scripts/bench-lib.mjs variants, e.g.
 * `node scripts/bench-cold.mjs src/bench-serialize.ts#compact`). The harness calls `prepare` once
 * per fixture, untimed, and times `compact(tree)`; `warmup` runs at module scope when the bench
 * warms up. In src/ so a base worktree has it at the same path (perf.yml compares the two).
 * Not exported from the package.
 */
import { parse } from "./index.js";
import { serialize } from "./serialize.js";
import type { XmlDocument } from "./types.js";

/** The tree the timed calls serialize: the fixture parsed once. */
export function prepare(xml: string): XmlDocument {
  return parse(xml);
}

/** Compact output, no options. */
export function compact(document: XmlDocument): string {
  return serialize(document);
}

export { warmupSerializer as warmup } from "./warmup-serializer.js";
