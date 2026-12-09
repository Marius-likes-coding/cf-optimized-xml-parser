# cf-optimized-xml-parser

A fast, spec-correct XML parser and serializer built for Cloudflare Workers.

- **Fast where Workers actually run code.** Cloudflare compiles JavaScript on the request thread and discards isolates often, so the parser is designed and measured for the first 100 parses in a fresh isolate: 1.1–2.1× less CPU than txml and 5–11× less than fast-xml-parser on realistic documents.
- **Small trees.** Output strings are zero-copy slices of the input; retained trees are about half the size of txml's or fast-xml-parser's.
- **Spec-correct with cheap checks.** Malformed input throws `XmlError` with line and column; line endings and attribute whitespace are normalized as XML 1.0 requires. Passes every test of the W3C conformance suite that lies within its documented scope.
- **Safe on untrusted input.** No external entities, no DTD entity expansion, structural limits, linear time; fuzzed with 1.5 million mutated inputs.
- **Writes it back.** `serialize()` turns a tree into XML that parses back to the same tree, and throws on trees that can't be written as well-formed XML instead of letting their content inject markup.
- **Tiny and dependency-free.** About 7 kB brotli, Web APIs only.

## Install

```bash
npm install cf-optimized-xml-parser
```

## Usage

```ts
import { childNodes, getAttribute, isElement, parse, textContent } from "cf-optimized-xml-parser";

export default {
  async fetch(): Promise<Response> {
    const response = await fetch("https://example.com/feed.xml");
    const doc = parse(await response.arrayBuffer()); // or: parse(await response.text())

    const channel = childNodes(doc.root).find((node) => isElement(node) && node.name === "channel");
    const items = channel && isElement(channel) ? childNodes(channel).filter(isElement) : [];
    const titles = items
      .filter((item) => item.name === "item")
      .map((item) =>
        textContent(childNodes(item).find((c) => isElement(c) && c.name === "title") ?? ""),
      );

    return Response.json({ version: getAttribute(doc.root, "version"), titles });
  },
};
```

## Output format

```xml
<?xml version="1.0"?>
<!-- feed -->
<rss version="2.0">
  <item id="1"><title>A &amp; B</title><link>https://x</link></item>
  <item id="2"><title>C</title><!-- note --></item>
</rss>
```

parses to

```js
{
  root: <the rss element below>,
  children: [                                   // top-level nodes in document order
    { name: "#comment", attrs: null, children: " feed " },
    { name: "rss", attrs: ["version", "2.0"], children: [
      { name: "item", attrs: ["id", "1"], children: [
        { name: "title", attrs: null, children: "A & B" },
        { name: "link", attrs: null, children: "https://x" },
      ] },
      { name: "item", attrs: ["id", "2"], children: [
        { name: "title", attrs: null, children: "C" },
        { name: "#comment", attrs: null, children: " note " },
      ] },
    ] },
  ],
}
```

- Every node has the shape `{ name, attrs, children }`, so V8 keeps them on one hidden class. Comments are named `"#comment"`, processing instructions `"?" + target`; element names never start with `#` or `?`. Text is a plain string.
- `attrs` is a flat `[name, value, name, value, …]` array in document order, or `null`.
- `children` is `null` when empty, **the string itself when the only child is text**, and an array otherwise. `childNodes(element)` always returns an array.
- CDATA becomes ordinary text, merged with neighbouring text. Entity and character references are decoded. Whitespace-only text between elements is dropped (also where `xml:space="preserve"` asks to keep it); other text is never trimmed.
- Line endings are normalized to `\n`; attribute values have literal tabs and newlines turned into spaces, as XML 1.0 requires.
- The XML declaration and DOCTYPE are not part of the tree.
- Strings in the result are slices of the input and keep it in memory. Use the result within the request that produced it.

These choices were measured, not guessed: flat attributes and folded text children made parsing faster and trees smaller than the alternatives (`research/spikes/s2-tree-building.md`).

## API

### `parse(input, options?)`

Returns `{ root, children }` or throws `XmlError`.

`input` is a `string`, an `ArrayBuffer` or any `ArrayBufferView` (for example a `Uint8Array`). Bytes are decoded once: a byte order mark (UTF-8, UTF-16LE/BE) decides, otherwise the declaration's `encoding` (any WHATWG encoding), otherwise UTF-8. Invalid byte sequences throw. When you have a `Response`, pass whichever you like: `response.text()` and `response.arrayBuffer()` measured within ±20% of each other.

| option          | default | limits                                            |
| --------------- | ------: | ------------------------------------------------- |
| `maxDepth`      |     256 | element nesting depth                             |
| `maxAttributes` |     200 | attributes on one element                         |
| `maxNameLength` |    1000 | length of an element, attribute or PI target name |

The DOCTYPE is capped at 64 KiB. There is no input-size limit; you control how much you pass in.

### `XmlError`

Thrown for input that isn't well-formed or exceeds a limit. It has `offset` (UTF-16 code units into the input, or into the decoded text for bytes), `line` and `column`. Messages never quote the input.

### `warmup()`

Parses two small built-in documents 10 times, once per isolate. Call it at module scope when one Worker parses documents of different shapes:

```ts
import { parse, warmup } from "cf-optimized-xml-parser";
warmup();
```

Why: V8 optimizes the parser after a few parses of the first document it sees. A later document that reaches parser paths the first one never used deoptimizes that code, and the recompile costs 24–45 ms of CPU on Cloudflare's request thread. `warmup()` gives V8 feedback for every path up front; in traces, the deopts disappear. At module scope it runs under Cloudflare's startup budget, not a request's CPU time (`research/spikes/s5-jit-behavior.md`).

### `serialize(input, options?)`

Writes a document, or any node (element, comment, PI or text), as an XML string:

```ts
import { parse, serialize } from "cf-optimized-xml-parser";

const doc = parse(await request.text());
doc.root.attrs = ["updated", "yes"];
return new Response(serialize(doc, { declaration: true }), {
  headers: { "content-type": "application/xml; charset=utf-8" },
});
```

For every document `parse()` returns, `parse(serialize(doc))` deep-equals `doc`, with any options. By default the output is compact (no added whitespace). Attribute values use double quotes, and the minimum is escaped:

| node         | written as                                                                                                                                                                          |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| text         | `&` `<` `>` as `&amp;` `&lt;` `&gt;`, CR as `&#13;`. Text that is all whitespace writes its first character as a reference (`&#32;`), because the parser drops whitespace-only text |
| attribute    | `name="value"`, `&` `<` `"` as `&amp;` `&lt;` `&quot;`, tab, LF and CR as `&#9;` `&#10;` `&#13;` (the parser would turn them into spaces)                                           |
| element      | `<name/>` when `children` is `null`, otherwise `<name …>children</name>`                                                                                                            |
| comment / PI | `<!--data-->`, `<?target data?>`                                                                                                                                                    |

| option        | default | effect                                                                                    |
| ------------- | ------: | ----------------------------------------------------------------------------------------- |
| `declaration` |   false | start with `<?xml version="1.0" encoding="UTF-8"?>`                                       |
| `indent`      |    none | indentation per level, for example `"  "` or `"\t"`; spaces and tabs only, `""` = compact |
| `maxDepth`    |     256 | element nesting depth; pass the value you parsed with if you raised it in parse           |

With `indent`, every child of element-only content goes on a line of its own, and so do top-level nodes and the declaration. An element with text among its children is written inline, with everything inside it, so text never changes. That whitespace sits only between markup, and the parser drops it again. There is no trailing newline:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<feed a="1">
  <title>T &amp; U</title>
  <entry>
    <!--note-->
    <p>mixed <b>bold</b> tail</p>
    <empty/>
  </entry>
</feed>
```

Trees you build or change yourself are checked. `serialize()` throws `TypeError` for anything that can't be written as well-formed XML: an invalid element, attribute or PI name, a duplicate attribute, `--` in a comment or a trailing `-`, `?>` in PI data, a PI named `xml`, an `attrs` array of odd length or with non-string values, `children` that isn't `null`, a string or an array, and a document whose `children` don't hold exactly one element, `doc.root`, or hold text. It throws `RangeError` for nesting deeper than `maxDepth`, which also stops cyclic trees, and for an invalid option. Messages never quote the tree's content.

A hand-built tree comes back from `parse(serialize(tree))` the way the parser normalizes it: adjacent strings merged, empty strings gone, empty `attrs` and `children` arrays turned into `null`, a lone text child folded into a string, CRLF in comments and PIs turned into LF, and leading whitespace of PI data dropped. Lone surrogates aren't checked, as in `parse()`.

The result is one flat string, ready for a `Response` or `TextEncoder`.

### `serializeToBytes(input, options?)`

`serialize()` encoded as UTF-8, the encoding the declaration names, as a `Uint8Array`. Same options and errors. Lone surrogates become U+FFFD, as with `TextEncoder`.

### `warmupSerializer(options?)`

Serializes two small built-in documents 16 times, once per isolate. Call it at module scope when one Worker serializes documents of different shapes, after `warmup()` if the Worker also parses different shapes:

```ts
import { serialize, warmup, warmupSerializer } from "cf-optimized-xml-parser";
warmup();
warmupSerializer(); // or warmupSerializer({ indent: "  " }) for indented output
```

Indented output has its own code path, so pass the `indent` you use; call it once per kind of output if the Worker writes both. Other options don't matter.

It works like `warmup()` does for the parser. Without it, the first document that reaches new serializer paths (an SVG after RSS feeds) deoptimizes the serializer, and V8 compiles it again on the request thread. In a test on Cloudflare, warming up first cut the CPU of 140 serializations across seven document shapes from 149 ms to 95 ms. It costs about 2 ms at startup (`research/spikes/s6-serializer.md`). It is separate from `warmup()` so Workers that only parse don't bundle the serializer.

### Helpers

| function                                                              | returns                                                                     |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `getAttribute(element, name)`                                         | the attribute's value or `undefined`                                        |
| `attributes(element)`                                                 | all attributes as a null-prototype object                                   |
| `childNodes(element)`                                                 | the children as an array, also when a lone text child is stored as a string |
| `textContent(node)`                                                   | the text of a node and its descendants, without comments and PIs            |
| `isElement(node)`, `isComment(node)`, `isProcessingInstruction(node)` | type guards                                                                 |

Types: `XmlDocument`, `XmlElement`, `XmlComment`, `XmlProcessingInstruction`, `XmlNode`, `ParseOptions`, `SerializeOptions`.

## Conformance and scope

A non-validating XML 1.0 (5th edition) parser. It rejects every well-formedness error it can detect cheaply: mismatched or unclosed tags, duplicate attributes, unknown entities, invalid character references, `]]>` in text, `--` in comments, misplaced or malformed declarations and DOCTYPEs, invalid names, and more.

Deliberately out of scope:

- **DTDs.** The DOCTYPE's head is checked, its internal subset is skipped. Entities declared there are not expanded, so documents that use them throw "unknown entity". External DTDs and entities are never fetched.
- **Namespaces.** Prefixes stay part of the name (`"x:child"`); namespace constraints aren't enforced.
- **Character validity.** Control characters and lone surrogates aren't rejected: checking them would cost up to 3× on non-ASCII documents.
- **XML 1.1** is refused; other `1.x` versions are processed as 1.0, as the spec allows.

W3C XML Conformance Test Suite: 1,263 of 1,736 applicable tests pass. Every failure falls under the scope decisions above (`research/conformance.md`); `npm run conformance` runs it. All 1,174 suite documents that parse also round-trip, compact and indented: `parse(serialize(doc))` equals `doc`.

## Security

- Only the five predefined entities and character references are expanded, so output can't grow beyond the input (no billion-laughs or quadratic blowup), and nothing is ever fetched (no XXE).
- Parsing is iterative and linear: deep nesting can't overflow the stack, and duplicate-attribute checks stay linear even with raised limits.
- A seeded mutation fuzzer (`npm run fuzz`) checks that any input either parses or throws `XmlError`; CI runs 50,000 inputs on every push. Every input that parses must also round-trip through `serialize()`, compact, indented and as bytes.
- `serialize()` checks names, comments and PIs and escapes text and attribute values, so no content of a tree can close a comment, a PI or an attribute early, or inject elements (the injection bugs other serializers had: `-->`, `?>`, `]]>`). A second fuzzer builds hostile trees and checks that each one either throws or parses back to the same tree. The walk is iterative; `maxDepth` bounds it and stops cyclic trees.
- Names are values, never object keys, and `attributes()` returns a null-prototype object, so `__proto__` in a document is harmless.

## Performance

Total CPU over the first 100 parses in a fresh isolate, in local workerd with Cloudflare's production JIT flags (compilation on the request thread). Milliseconds, lower is better:

| document (~100 KB)   | this parser | txml | fast-xml-parser |
| -------------------- | ----------: | ---: | --------------: |
| RSS feed             |      **73** |   92 |             439 |
| SVG, attribute-heavy |     **135** |  237 |             999 |
| SOAP response        |     **115** |  161 |             773 |
| S3 listing, minified |      **98** |  111 |             504 |
| Word document body   |      **96** |  199 |             936 |
| Sitemap              |      **86** |  123 |             570 |
| RSS, 3.5 KB          |     **5.4** |  9.3 |            59.5 |

txml decodes no entities and checks almost nothing; fast-xml-parser runs in `preserveOrder` mode, its closest output to ours. On Cloudflare, a cold parse of a ~120 KB document takes 2–5 ms and a warm one under 1 ms.

Documents containing any character above U+00FF are stored by V8 at two bytes per character, which doubles the input's memory but barely changes parse time.

Serializing: total CPU over the first 100 `serialize()` calls in a fresh isolate, one call per request (`npm run bench:cold`, 2026-12-09). Each library writes the tree its own parser built. Milliseconds, lower is better:

| document (~100 KB)   | this serializer |    txml | fast-xml-parser |
| -------------------- | --------------: | ------: | --------------: |
| RSS feed             |          **47** |      69 |             145 |
| SVG, attribute-heavy |          **89** |     269 |             556 |
| SOAP response        |          **61** |     148 |             319 |
| S3 listing, minified |          **48** |      93 |             197 |
| Word document body   |          **64** |     133 |             307 |
| Sitemap              |          **61** |     108 |             245 |
| RSS, 3.5 KB          |             7.9 | **5.8** |            14.6 |

txml's `stringify` runs with entity encoding on, checks nothing, and gets a tree without comments (its parser keeps them as raw strings, which `stringify` would escape); fast-xml-parser uses its `XMLBuilder` in `preserveOrder` mode. On very small documents this serializer's checks and per-call setup cost more than txml's plain string building.

Methodology and more numbers: `bench/README.md` and `research/`.

## How it's built

One hot function scans with native `indexOf` jumps (fast in every JIT tier, which matters because Workers often run cold code), matches names with a sticky regular expression, finds `&`, `\r` and `]]>` through memoized searches, and builds every node from one object literal. The choices come from measured spikes, documented in `research/SYNTHESIS.md` and `research/spikes/`.

## Develop

```bash
npm ci
npm run fixtures:generate
npm test               # unit tests in workerd
npm run fuzz           # mutation fuzzing
npm run conformance    # W3C XML Conformance Test Suite
npm run bench:pr       # your changes vs origin/main, paired, in local workerd (the CI gate)
npm run bench:pr:remote  # the same on a real Cloudflare Worker (needs `wrangler login`)
npm run build
```

Every pull request runs both comparisons and gets one comment with the results. A significant slowdown of 5% in the local comparison fails the check, unless the PR has the label `perf-regression-accepted`; the Cloudflare comparison is reported but doesn't block (see `bench/README.md` for why). `bench/README.md` covers the benchmark tooling (paired checks, tier profiles, A/B, cold isolates, memory). `docs/implementation-plan.md` is the roadmap this version was built from.

## Publishing (npm OIDC trusted publishing, no token)

1. One-time manual publish to claim the unscoped name:
   `npm publish --access public` (as `marius-likes-coding`).
2. At `npmjs.com/package/cf-optimized-xml-parser` → Settings → Trusted Publisher → GitHub Actions → owner/repo + `release.yml` → allow `publish`.
3. Merge conventional commits to `main` — `semantic-release` versions, tags, publishes with provenance and writes the release notes to GitHub Releases. It commits nothing back to `main`, so the required checks apply to every change.

The perf checks need the repository secret `CLOUDFLARE_API_TOKEN` (Workers Scripts Edit, Workers Tail Read).
