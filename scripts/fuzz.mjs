#!/usr/bin/env node
/**
 * Seeded mutation fuzzer for parse() and serialize(). Mutates small documents (the matrix's small
 * fixtures plus hand-written ones covering every construct) with XML-significant fragments and
 * random bytes, and checks that parse() either returns a document or throws XmlError: never
 * another error type, a stack overflow, or a slow parse. Every document that parses must round
 * trip: parse(serialize(doc)) equals doc, also with the declaration, indented, and as bytes from
 * serializeToBytes(). A second fuzzer builds
 * hostile trees directly (bad names, "--", "?>", "]]>", quotes, CR): serialize() must either
 * throw TypeError/RangeError or write XML that parses back to the same tree, after the parser's
 * own normalizations. Runs in Node on the bundled source (pure JS; workerd isn't needed to find
 * crashes).
 *
 * Usage: node scripts/fuzz.mjs   env: ITERATIONS (default 20000; the tree fuzzer runs as many),
 *   SEED (default random)
 * On failure it prints the seed and writes the input to bench/results/fuzz-failure.xml.
 */
import { buildSync } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const iterations = Number(process.env.ITERATIONS ?? "20000");
const seed = Number(process.env.SEED ?? Math.floor(Math.random() * 2 ** 31));

const bundle = buildSync({
  entryPoints: ["src/index.ts"],
  bundle: true,
  format: "esm",
  write: false,
  platform: "neutral",
});
const { parse, serialize, serializeToBytes, XmlError } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

/** mulberry32: small, fast, seedable. */
function random32(state) {
  let s = state;
  return () => {
    // eslint-disable-next-line unicorn/prefer-math-trunc -- `| 0` wraps to int32, which the PRNG needs
    s = (s + 0x6d_2b_79_f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
const random = random32(seed);
const pick = (items) => items[Math.floor(random() * items.length)];
const int = (max) => Math.floor(random() * max);

const corpus = [
  readFileSync("test/fixtures/generated/matrix/rss-small.xml", "utf8"),
  readFileSync("test/fixtures/generated/matrix/s3-small.xml", "utf8"),
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<!DOCTYPE r [<!ENTITY e "x>y"><!-- ] -->]>` +
    `<!--c--><?p d?><r a="1" b='&amp;&#65;&#x42;' c="t\tu\r\nv"><e/><g h="1"/><x></x>` +
    `t &lt; &gt; &quot; &apos;<![CDATA[x <y> &]]>é“q”😀<n><m>deep</m></n ></r><!--end-->`,
  `<a:b xmlns:a="u"><a:c d="1" e="2" f="3" g="4" h="5" i="6" j="7" k="8" l="9" m="10" n="11" o="12" p="13" q="14" r="15" s="16" t="17"/></a:b>`,
];
const fragments = [
  "<",
  ">",
  "/",
  "=",
  '"',
  "'",
  "&",
  ";",
  "&amp;",
  "&#",
  "&#x",
  "&#xD800;",
  "&#0;",
  "&unknown;",
  "<!--",
  "-->",
  "--",
  "<![CDATA[",
  "]]>",
  "<?",
  "?>",
  "<?xml ",
  "<!DOCTYPE a [",
  "]>",
  "[",
  "]",
  "\r",
  "\n",
  "\t",
  " ",
  "\u0000",
  "￾",
  "\uD800",
  "é",
  "€",
  "😀",
  "<a>",
  "</a>",
  "<a/>",
  "a",
];

function mutate(text) {
  let out = text;
  const count = 1 + int(4);
  for (let step = 0; step < count; step++) {
    const at = int(out.length + 1);
    switch (int(4)) {
      case 0: {
        out = out.slice(0, at) + out.slice(at + 1 + int(8));
        break;
      }
      case 1: {
        out = out.slice(0, at) + pick(fragments) + out.slice(at);
        break;
      }
      case 2: {
        const from = int(out.length);
        out = out.slice(0, at) + out.slice(from, from + 1 + int(16)) + out.slice(at);
        break;
      }
      default: {
        out = out.slice(0, at) + String.fromCodePoint(int(0x1_00)) + out.slice(at + 1);
      }
    }
  }
  return out;
}

/** A copy of a tree with every lone surrogate replaced by U+FFFD. */
function wellFormed(value) {
  if (typeof value === "string") return value.toWellFormed();
  if (value === null) return null;
  if (Array.isArray(value)) return value.map(wellFormed);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, wellFormed(item)]));
}

let accepted = 0;
let rejected = 0;
let slowest = 0;
const start = performance.now();
for (let iteration = 0; iteration < iterations; iteration++) {
  const input = mutate(pick(corpus));
  const asBytes = iteration % 5 === 0;
  const t0 = performance.now();
  let failure;
  try {
    const doc = parse(asBytes ? new TextEncoder().encode(input) : input);
    if (typeof doc?.root?.name !== "string") failure = "returned no root";
    accepted++;
    const expected = JSON.stringify(doc);
    for (const options of [undefined, { declaration: true }, { indent: "  " }]) {
      if (JSON.stringify(parse(serialize(doc, options))) !== expected) {
        failure ??= `round trip changed the tree (${JSON.stringify(options)})`;
      }
    }
    // UTF-8 can't hold lone surrogates: serializeToBytes() writes them as U+FFFD, as documented.
    const expectedBytes = input.isWellFormed() ? expected : JSON.stringify(wellFormed(doc));
    const bytesOptions = { indent: "\t", declaration: true };
    if (JSON.stringify(parse(serializeToBytes(doc, bytesOptions))) !== expectedBytes) {
      failure ??= "round trip through serializeToBytes() changed the tree";
    }
  } catch (error) {
    if (error instanceof XmlError) rejected++;
    else failure = `${error?.constructor?.name ?? "throw"}: ${error?.message}`;
  }
  const elapsed = performance.now() - t0;
  slowest = Math.max(slowest, elapsed);
  if (elapsed > 250) failure ??= `slow parse: ${elapsed.toFixed(0)} ms`;
  if (failure !== undefined) {
    mkdirSync("bench/results", { recursive: true });
    writeFileSync("bench/results/fuzz-failure.xml", input);
    console.error(
      `FAIL at iteration ${iteration} (SEED=${seed}${asBytes ? ", bytes" : ""}): ${failure}`,
    );
    console.error("input written to bench/results/fuzz-failure.xml");
    process.exit(1);
  }
}
console.log(
  `fuzz ok: ${iterations} inputs (SEED=${seed}), ${accepted} parsed and round-tripped, ${rejected} rejected with XmlError, ` +
    `slowest ${slowest.toFixed(1)} ms, total ${((performance.now() - start) / 1000).toFixed(1)} s`,
);

// Hand-built trees. Names and data come from pools that mix valid values with every kind of
// markup a serializer could leak.
const VALID_NAMES = ["a", "b", "x:y", "é", "_", "a-b.c", "ns:é1", "__proto__", "constructor"];
const INVALID_NAMES = ["a b", "1a", "", "a>", 'a"', "a/", "#x", "?x"];
/** Mostly valid names, so most trees reach the writing path; one in ten is invalid. */
const name = () => (int(10) === 0 ? pick(INVALID_NAMES) : pick(VALID_NAMES));
const PIECES = [
  "t",
  " ",
  "\t",
  "\n",
  "\r",
  "\r\n",
  "<",
  ">",
  "&",
  '"',
  "'",
  "]]>",
  "--",
  "-",
  "?>",
  "<!--",
  "-->",
  "<a>",
  "</a>",
  "&amp;",
  "é",
  "€",
  "😀",
  "\u0000",
];
const text = () => Array.from({ length: int(5) }, () => pick(PIECES)).join("");

function tree(depth) {
  const children = [];
  for (let count = int(depth > 0 ? 5 : 2); count > 0; count--) {
    const kind = int(10);
    if (kind < 3) children.push(text());
    else if (kind === 3) children.push({ name: "#comment", attrs: null, children: text() });
    else if (kind === 4) {
      children.push({
        name: `?${int(10) === 0 ? pick(["xml", "XmL", "", "a b"]) : pick(["p", "p-q", "é"])}`,
        attrs: null,
        children: text(),
      });
    } else if (depth > 0) children.push(tree(depth - 1));
  }
  let attrs = null;
  if (int(2) === 0) {
    attrs = [];
    for (let count = int(depth === 0 ? 20 : 4); count > 0; count--) attrs.push(name(), text());
  }
  return {
    name: name(),
    attrs,
    children: children.length > 0 ? children : int(2) === 0 ? null : text(),
  };
}

/** The tree the parser would build from correct output: what normalize/merge rules leave. */
function normalized(node) {
  if (typeof node === "string") return node;
  if (node.name === "#comment")
    return { ...node, children: node.children.replaceAll(/\r\n?/g, "\n") };
  if (node.name.startsWith("?")) {
    return {
      ...node,
      children: node.children.replaceAll(/\r\n?/g, "\n").replace(/^[\t\n\r ]+/, ""),
    };
  }
  const attrs = node.attrs?.length ? node.attrs : null;
  if (node.children === null || typeof node.children === "string") {
    return { name: node.name, attrs, children: node.children === "" ? null : node.children };
  }
  const list = [];
  for (const child of node.children.map(normalized)) {
    if (child === "") continue;
    if (typeof child === "string" && typeof list.at(-1) === "string")
      list[list.length - 1] += child;
    else list.push(child);
  }
  const children =
    list.length === 0 ? null : list.length === 1 && typeof list[0] === "string" ? list[0] : list;
  return { name: node.name, attrs, children };
}

let written = 0;
let refused = 0;
for (let iteration = 0; iteration < iterations; iteration++) {
  const input = tree(3);
  // Every other tree is written indented: the added whitespace must vanish on parsing too.
  const options = iteration % 2 === 0 ? undefined : { indent: "  " };
  let failure;
  let out;
  try {
    out = serialize(input, options);
    written++;
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) refused++;
    else failure = `${error?.constructor?.name ?? "throw"}: ${error?.message}`;
  }
  // A root named "?…" is a PI: its output is a fragment, not a document, so it isn't reparsed.
  if (out !== undefined && !input.name.startsWith("?")) {
    try {
      const back = parse(out).root;
      if (JSON.stringify(back) !== JSON.stringify(normalized(input)))
        failure = "wrote XML that parses to a different tree";
    } catch (error) {
      failure = `wrote XML that doesn't parse: ${error?.message}`;
    }
  }
  if (failure !== undefined) {
    mkdirSync("bench/results", { recursive: true });
    writeFileSync(
      "bench/results/fuzz-failure.json",
      JSON.stringify({ input, options, out }, null, 1),
    );
    console.error(`FAIL at tree ${iteration} (SEED=${seed}): ${failure}`);
    console.error("tree written to bench/results/fuzz-failure.json");
    process.exit(1);
  }
}
console.log(
  `tree fuzz ok: ${iterations} trees, ${written} written and parsed back equal, ${refused} refused`,
);
