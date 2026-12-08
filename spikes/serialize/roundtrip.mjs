#!/usr/bin/env node
/**
 * S6 correctness gate for the spike variants: for every fixture (matrix, generated, warm-up
 * documents, edge cases) each variant's output must parse back to the same tree, and all variants
 * must produce identical output and identical accept/reject on hand-built trees.
 * Usage: node spikes/serialize/variants.mjs && node spikes/serialize/roundtrip.mjs
 */
import { buildSync } from "esbuild";
import { readdirSync, readFileSync } from "node:fs";

async function load(entry) {
  const code = buildSync({ entryPoints: [entry], bundle: true, format: "esm", write: false })
    .outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}

const names = readdirSync("spikes/serialize/gen").map((file) => file.replace(/\.ts$/, ""));
const modules = Object.fromEntries(
  await Promise.all(names.map(async (name) => [name, await load(`spikes/serialize/gen/${name}.ts`)])),
);
const { parse, WARMUP } = await load("spikes/serialize/roundtrip-lib.ts");

const docs = [];
for (const dir of ["test/fixtures/generated/matrix", "test/fixtures/generated"]) {
  for (const file of readdirSync(dir)) {
    if (file.endsWith(".xml") && !file.startsWith("large-5mb")) {
      docs.push([`${dir}/${file}`, readFileSync(`${dir}/${file}`, "utf8")]);
    }
  }
}
docs.push(
  ...WARMUP.map((xml, index) => [`warmup ${index}`, xml]),
  ["refs", `<a t="&#9;&#10;&#13; &quot;&lt;&amp;'>">&#32;<b>&#9;&#10;</b>&#13;&#13;x&#13;<c> </c>]]&gt;</a>`],
  ["ws-only ref", `<a><b>&#32;</b><c>&#x20; &#x20;</c><d>&#10;</d></a>`],
  ["pi/comment", `<?p?><!----><a><?q  d ?><!-- x - y --></a><?r x?>`],
  ["two-byte", `<ü:ñ ç·a-b.c_d='1' ζ='“2”'>x € &amp; 😀</ü:ñ>`],
);

let failures = 0;
const fail = (message) => {
  failures++;
  if (failures <= 20) console.error(message);
};
for (const [label, xml] of docs) {
  const doc = parse(xml);
  const expected = JSON.stringify(doc);
  let reference;
  for (const name of names) {
    let out;
    try {
      out = modules[name].serialize(doc, { maxDepth: 100_000 });
    } catch (error) {
      fail(`${name} ${label}: threw ${error}`);
      continue;
    }
    reference ??= out;
    if (out !== reference) fail(`${name} ${label}: output differs from ${names[0]}`);
    const back = JSON.stringify(parse(out, { maxDepth: 100_000 }));
    if (back !== expected) fail(`${name} ${label}: round trip changed the tree`);
  }
}

// Hand-built trees: every variant throws the same error type, or writes the same string.
const element = (name, attrs = null, children = null) => ({ name, attrs, children });
const hostile = [
  element("a b"),
  element(""),
  element("1a"),
  element("a", ["b c", "1"]),
  element("a", ["", "1"]),
  element("a", ["b", "1", "b", "2"]),
  element("a", ["b"]),
  element("a", ["b", 1]),
  element("a", null, [{ name: "#comment", attrs: null, children: "a--b" }]),
  element("a", null, [{ name: "#comment", attrs: null, children: "a-" }]),
  element("a", null, [{ name: "#other", attrs: null, children: "" }]),
  element("a", null, [{ name: "?xml", attrs: null, children: "" }]),
  element("a", null, [{ name: "?XmL", attrs: null, children: "" }]),
  element("a", null, [{ name: "?p", attrs: null, children: "a?>b" }]),
  element("a", null, [{ name: "?", attrs: null, children: "" }]),
  element("a", null, 5),
  { root: element("a"), children: [] },
  { root: element("a"), children: [element("a"), element("b")] },
  { root: element("a"), children: ["x", element("a")] },
  element("a", null, ["]]>", "\r\n", "<", "&"]),
  element("x:y", ["xmlns:x", "u", "__proto__", "v"], "t"),
];
const cyclic = element("a", null, []);
cyclic.children.push(cyclic);
hostile.push(cyclic);
const attrs34 = [];
for (let index = 0; index < 17; index++) attrs34.push(`a${index}`, "v");
hostile.push(element("a", [...attrs34]), element("a", [...attrs34, "a3", "w"]));

for (const [index, tree] of hostile.entries()) {
  let reference;
  for (const name of names) {
    let result;
    try {
      result = `ok ${modules[name].serialize(tree)}`;
    } catch (error) {
      result = `${error.constructor.name}`;
    }
    reference ??= result;
    if (result !== reference) fail(`${name} hostile #${index}: ${result} vs ${reference}`);
    if (result.startsWith("ok ")) {
      try {
        parse(result.slice(3));
      } catch (error) {
        fail(`${name} hostile #${index}: wrote unparseable XML (${error.message})`);
      }
    }
  }
  if (process.env.VERBOSE) console.log(`#${index}`, reference);
}

console.log(`${names.length} variants, ${docs.length} documents, ${hostile.length} hand-built trees: ${failures} failures`);
process.exit(failures > 0 ? 1 : 0);
