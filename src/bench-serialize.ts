/**
 * Bench entry for the serializer (scripts/bench-lib.mjs variants, e.g.
 * `node scripts/bench-cold.mjs src/bench-serialize.ts#compact`). The harness calls `prepare` once
 * per fixture, untimed, and times `compact(tree)` (or `indented`, `bytes`); `warmup` runs at
 * module scope when the bench warms up. In src/ so a base worktree has it at the same path (perf.yml compares the two).
 * Not exported from the package.
 */
import { parse } from "./index.js";
import { serialize, serializeToBytes } from "./serialize.js";
import type { SerializeOptions, XmlDocument } from "./types.js";
import { warmupSerializer } from "./warmup-serializer.js";

/** The tree the timed calls serialize: the fixture parsed once. */
export function prepare(xml: string): XmlDocument {
  return parse(xml);
}

/** Compact output, no options. */
export function compact(document: XmlDocument): string {
  return serialize(document);
}

const INDENTED: SerializeOptions = { indent: "  " };

/** Indented output, two spaces per level. */
export function indented(document: XmlDocument): string {
  return serialize(document, INDENTED);
}

/** Compact output as UTF-8 bytes. */
export function bytes(document: XmlDocument): Uint8Array {
  return serializeToBytes(document);
}

/** Both walks, as a Worker that writes both kinds of output would warm them. */
export function warmup(): void {
  warmupSerializer();
  warmupSerializer(INDENTED);
}
