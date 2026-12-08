import { XMLBuilder, XMLParser } from "fast-xml-parser";
import { parse as txmlParse, stringify as txmlStringify } from "txml/txml";

/**
 * Serializers under comparison, each serializing its own library's parse output of the fixture.
 * The tree is built untimed by the function's `prepare` (scripts/bench-lib.mjs), so a bench
 * measures serialization only: `node scripts/bench-cold.mjs bench/compare/serializers.ts#txml`.
 */
type Serializer = ((tree: never) => string) & { prepare: (xml: string) => unknown };

const withPrepare = <T extends (tree: never) => string>(
  serialize: T,
  prepare: (xml: string) => unknown,
): T & Serializer => Object.assign(serialize, { prepare });

/**
 * txml with entity encoding on (its default writes text and values unescaped). Comments are not
 * kept: txml stores them as raw strings, which stringify would escape as text.
 */
export const txml = withPrepare(
  (tree: ReturnType<typeof txmlParse>) => txmlStringify(tree, { encodeEntities: true }),
  (xml) => txmlParse(xml, { noChildNodes: [] }),
);

// The parser options of bench/compare/parsers.ts; the builder mirrors them.
const fxpOptions = {
  preserveOrder: true,
  ignoreAttributes: false,
  commentPropName: "#comment",
  parseTagValue: false,
  parseAttributeValue: false,
} as const;
const fxpParser = new XMLParser(fxpOptions);
// The deprecated export re-exports fast-xml-builder (the same code), via the declared dependency.
// eslint-disable-next-line @typescript-eslint/no-deprecated
const fxpBuilder = new XMLBuilder(fxpOptions);

/** fast-xml-parser's XMLBuilder in preserveOrder mode (entities escaped by default). */
export const fastXmlParser = withPrepare(
  (tree: unknown) => fxpBuilder.build(tree),
  (xml) => fxpParser.parse(xml),
);
