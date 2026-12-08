import { parseString, resetParser } from "./parse-string.js";
import { serialize } from "./serialize.js";
import type { SerializeOptions, XmlDocument } from "./types.js";

/**
 * Serializer warm-up documents. Parsed once, then serialized, so V8 has type feedback for every
 * serializer path before it optimizes: without it, a document of a new shape deoptimizes the
 * serializer and pays a recompile on the request thread (research/spikes/s6-serializer.md,
 * confirmed on Cloudflare). Their trees are what parse() returns, so the object shapes match
 * real input. They contain what the parser's warm-up documents can't give the serializer:
 * whitespace-only text and CR (from character references), attribute values with every escaped
 * character twice (each memoized search refreshes), more than 16 attributes (the Set duplicate
 * check), text that starts with whitespace, PIs with and without data (and a three-letter target,
 * the length that gets the "xml" check), text without "&" that needs escaping, and two-byte text.
 */
const COMMON =
  "<!-- top --><?app top data?><?empty?>\n" +
  '<k:root xmlns:k="urn:k" a="1" b="x &amp; &lt; &quot; &amp; &lt; &quot;" ' +
  'c="&#9;t&#9;&#10;n&#10;&#13;r&#13;" d="TEXT">\n' +
  '  <e/><g h="1"/><x></x>\n' +
  `  <w ${Array.from({ length: 18 }, (_, index) => `a${String(index)}="${String(index)}"`).join(" ")}/>\n` +
  '  <e x="1" y="2" z="3">t &lt; &gt; &amp; &lt; &gt; &amp; &#13;&#13; TEXT</e>\n' +
  "  <s>&#32;</s><s>&#9;&#10; </s>\n" +
  "  <m>  lead <b>bold</b> TEXT <!-- in --><?p in data?><?q?> tail</m>\n" +
  "  <n><o><p>deep</p></o><o/></n>\n" +
  "</k:root>\n<!-- end -->\n";

/** Serializer warm-up document with only one-byte characters. */
export const SERIALIZER_WARMUP_ONE_BYTE = COMMON.replaceAll("TEXT", "café");

/** Serializer warm-up document with characters above U+00FF. */
export const SERIALIZER_WARMUP_TWO_BYTE = COMMON.replaceAll("TEXT", "“quoted” €");

/** Text inputs: `serialize()` also takes a lone string. */
const TEXTS = ["a < b > c", "“a” & b"];

/**
 * 16 calls: V8 allocates feedback after about 8, and every kind of call (document, document with
 * declaration, element, text) must run after that too. Few enough that the serializer isn't
 * optimized on warm-up feedback alone.
 */
const CALLS = 16;

let warmedCompact = false;
let warmedIndented = false;

/**
 * Primes V8's type feedback for `serialize()`, once per isolate. Call it at module scope, where
 * Cloudflare runs it under the startup budget instead of a request's CPU time:
 *
 *   import { serialize, warmupSerializer } from "cf-optimized-xml-parser";
 *   warmupSerializer();
 *
 * Worth it when one Worker serializes documents of different shapes. Indented output has a walk
 * of its own: pass the `indent` you serialize with to warm that one up instead, and call it once
 * per kind of output the Worker writes. Other options don't matter. Later calls for an
 * already-warmed kind do nothing.
 */
export function warmupSerializer(options?: Pick<SerializeOptions, "indent">): void {
  const indent = options?.indent;
  const indented = indent !== undefined && indent !== "";
  if (indented ? warmedIndented : warmedCompact) return;
  let documents: XmlDocument[];
  try {
    documents = [
      parseString(SERIALIZER_WARMUP_ONE_BYTE, 256, 200, 1000),
      parseString(SERIALIZER_WARMUP_TWO_BYTE, 256, 200, 1000),
    ];
  } finally {
    resetParser();
  }
  const plain: SerializeOptions = indented ? { indent } : {};
  const declaration: SerializeOptions = indented
    ? { indent, declaration: true }
    : { declaration: true };
  for (let index = 0; index < CALLS; index++) {
    const document = documents[(index >> 2) & 1] as XmlDocument;
    switch (index & 3) {
      case 0: {
        serialize(document, plain);
        break;
      }
      case 1: {
        serialize(document, declaration);
        break;
      }
      case 2: {
        serialize(document.root, plain);
        break;
      }
      default: {
        serialize(TEXTS[(index >> 2) & 1] as string, plain);
      }
    }
  }
  if (indented) warmedIndented = true;
  else warmedCompact = true;
}
