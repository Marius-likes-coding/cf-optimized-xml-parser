#!/usr/bin/env node
/**
 * Writes the S6 serializer variants to spikes/serialize/gen/<name>.ts: each is base.ts with one
 * `//#region` replaced, a full copy so no two variants share a function (and its V8 feedback) in
 * one bench Worker. Usage: node spikes/serialize/variants.mjs
 *
 * S6a (escape check): a-regex, a-loop (fast check), a-replace (slow path)
 * S6b (output):       b-join
 * S6c (names):        c-plain, c-set, c-ascii
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const base = readFileSync("spikes/serialize/base.ts", "utf8");

function swap(source, region, body) {
  const start = source.indexOf(`//#region ${region}\n`);
  const end = source.indexOf(`//#endregion ${region}\n`);
  if (start === -1 || end === -1) throw new Error(`no region ${region}`);
  return `${source.slice(0, start)}//#region ${region}\n${body.trim()}\n${source.slice(end)}`;
}

const variants = {
  base: [],
  "a-regex": [
    [
      "text-check",
      `
const TEXT_SPECIAL = /[&<>\\r]/;
function escapeText(text: string): string {
  if (!TEXT_SPECIAL.test(text)) {
    const c = text.charCodeAt(0);
    if (c !== 32 && c !== 10 && c !== 9) return text;
    return whitespaceText(text);
  }
  return escapeTextSlow(text);
}`,
    ],
    [
      "attribute-check",
      `
const ATTRIBUTE_SPECIAL = /[&<"\\t\\n\\r]/;
function escapeAttribute(value: string): string {
  if (!ATTRIBUTE_SPECIAL.test(value)) return value;
  return escapeAttributeSlow(value);
}`,
    ],
  ],
  "a-loop": [
    [
      "text-check",
      `
function escapeText(text: string): string {
  const length = text.length;
  for (let index = 0; index < length; index++) {
    const c = text.charCodeAt(index);
    if (c <= 62 && (c === 38 || c === 60 || c === 62 || c === 13)) return escapeTextSlow(text);
  }
  const c = text.charCodeAt(0);
  if (c !== 32 && c !== 10 && c !== 9) return text;
  return whitespaceText(text);
}`,
    ],
    [
      "attribute-check",
      `
function escapeAttribute(value: string): string {
  const length = value.length;
  for (let index = 0; index < length; index++) {
    const c = value.charCodeAt(index);
    if (c <= 60 && (c === 38 || c === 60 || c === 34 || c === 9 || c === 10 || c === 13))
      return escapeAttributeSlow(value);
  }
  return value;
}`,
    ],
  ],
  "a-replace": [
    [
      "text-slow",
      `
const TEXT_ESCAPES = /[&<>\\r]/g;
const TEXT_REFERENCES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\\r": "&#13;" };
function escapeTextSlow(text: string): string {
  return text.replace(TEXT_ESCAPES, (c) => TEXT_REFERENCES[c] as string);
}`,
    ],
  ],
  "c-plain": [
    [
      "name-check",
      `
function checkName(name: string, what: string): void {
  if (typeof name !== "string" || !isName(name)) invalid(\`invalid \${what} name\`);
}

function resetNames(): void {}`,
    ],
  ],
  "c-set": [
    [
      "name-check",
      `
const checkedNames = new Set<string>();

function checkName(name: string, what: string): void {
  if (checkedNames.has(name)) return;
  if (typeof name !== "string" || !isName(name)) invalid(\`invalid \${what} name\`);
  checkedNames.add(name);
}

function resetNames(): void {
  checkedNames.clear();
}`,
    ],
  ],
  "c-ascii": [
    [
      "name-check",
      `
/** ASCII names by a character loop; anything else (or a failure) by NAME_RE. */
function checkName(name: string, what: string): void {
  const length = name.length;
  let c = name.charCodeAt(0);
  if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c === 58) {
    let index = 1;
    for (; index < length; index++) {
      c = name.charCodeAt(index);
      if (
        !(
          (c >= 97 && c <= 122) ||
          (c >= 65 && c <= 90) ||
          (c >= 48 && c <= 58) ||
          c === 95 ||
          c === 45 ||
          c === 46
        )
      )
        break;
    }
    if (index === length) return;
  }
  if (typeof name !== "string" || !isName(name)) invalid(\`invalid \${what} name\`);
}

function resetNames(): void {}`,
    ],
  ],
  "b-join": [
    [
      "write",
      `
/** Output pieces; joined once at the end. Module-level so its elements kind never changes. */
const parts: string[] = [""];

function attributesInto(attrs: string[]): void {
  const length = attrs.length;
  if ((length & 1) !== 0) invalid("attrs must hold name/value pairs");
  for (let index = 0; index < length; index += 2) {
    const name = attrs[index] as string;
    const value = attrs[index + 1] as string;
    checkName(name, "attribute");
    if (typeof value !== "string") invalid("attribute values must be strings");
    if (length <= 32) {
      for (let k = 0; k < index; k += 2) if (attrs[k] === name) invalid("duplicate attribute");
    } else {
      if (index === 0) seenAttributes.clear();
      if (seenAttributes.has(name)) invalid("duplicate attribute");
      seenAttributes.add(name);
    }
    parts.push(" ", name, '="', escapeAttribute(value), '"');
  }
}

function write(input: XmlDocument | XmlNode, maxDepth: number): string {
  let list: XmlNode[];
  if (typeof input === "string") {
    single[0] = input;
    list = single;
  } else if ((input as XmlElement).name === undefined) list = documentNodes(input as XmlDocument);
  else {
    single[0] = input as XmlNode;
    list = single;
  }
  parts.length = 0;
  let depth = 0;
  let index = 0;
  for (;;) {
    if (index < list.length) {
      const node = list[index++] as XmlNode;
      if (typeof node === "string") {
        parts.push(escapeText(node));
        continue;
      }
      const name = node.name;
      const first = name.charCodeAt(0);
      if (first === 35 || first === 63) {
        parts.push(markup(node as XmlElement));
        continue;
      }
      if (depth === maxDepth) throw new RangeError("nesting deeper than maxDepth (or a cycle)");
      checkName(name, "element");
      const attrs = node.attrs;
      parts.push("<", name);
      if (attrs !== null) attributesInto(attrs);
      const children = node.children;
      if (children === null) {
        parts.push("/>");
        continue;
      }
      if (typeof children === "string") {
        parts.push(">", escapeText(children), "</", name, ">");
        continue;
      }
      if (!Array.isArray(children)) invalid("children must be null, a string or an array");
      parts.push(">");
      lists[depth] = list;
      indexes[depth] = index;
      open[depth] = node as XmlElement;
      depth++;
      list = children;
      index = 0;
      continue;
    }
    if (depth === 0) break;
    depth--;
    parts.push("</", (open[depth] as XmlElement).name, ">");
    list = lists[depth] as XmlNode[];
    index = indexes[depth] as number;
  }
  const out = parts.join("");
  parts.length = 0;
  lists.length = 0;
  indexes.length = 0;
  open.length = 0;
  single[0] = "";
  resetNames();
  return out;
}`,
    ],
  ],
};

const pick = (name, region) => variants[name].find(([r]) => r === region);
const CHAIN = [
  [
    "text-slow",
    `
function escapeTextSlow(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\\r", "&#13;");
}`,
  ],
  [
    "attribute-slow",
    `
function escapeAttributeSlow(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll('"', "&quot;")
    .replaceAll("\\t", "&#9;")
    .replaceAll("\\n", "&#10;")
    .replaceAll("\\r", "&#13;");
}`,
  ],
];
const REPLACE_ATTRIBUTE = [
  "attribute-slow",
  `
const ATTRIBUTE_ESCAPES = /[&<"\\t\\n\\r]/g;
const ATTRIBUTE_REFERENCES: Record<string, string> = {
  "&": "&amp;", "<": "&lt;", '"': "&quot;", "\\t": "&#9;", "\\n": "&#10;", "\\r": "&#13;",
};
function escapeAttributeSlow(value: string): string {
  return value.replace(ATTRIBUTE_ESCAPES, (c) => ATTRIBUTE_REFERENCES[c] as string);
}`,
];
const AC = [...variants["a-regex"], pick("c-set", "name-check")];
variants.ac = AC;
variants.acr = [...AC, pick("a-replace", "text-slow"), REPLACE_ATTRIBUTE];
variants.acc = [...AC, ...CHAIN];
// Memoized indexOf jumps (the parser's technique): one native search per special character.
const MEMO = [
  [
    "text-slow",
    `
function escapeTextSlow(text: string): string {
  const length = text.length;
  let amp = text.indexOf("&");
  if (amp === -1) amp = length;
  let lt = text.indexOf("<");
  if (lt === -1) lt = length;
  let gt = text.indexOf(">");
  if (gt === -1) gt = length;
  let cr = text.indexOf("\\r");
  if (cr === -1) cr = length;
  let out = "";
  let last = 0;
  for (;;) {
    let at = amp;
    let reference = "&amp;";
    if (lt < at) {
      at = lt;
      reference = "&lt;";
    }
    if (gt < at) {
      at = gt;
      reference = "&gt;";
    }
    if (cr < at) {
      at = cr;
      reference = "&#13;";
    }
    if (at === length) break;
    out += text.slice(last, at) + reference;
    last = at + 1;
    if (at === amp) {
      amp = text.indexOf("&", last);
      if (amp === -1) amp = length;
    } else if (at === lt) {
      lt = text.indexOf("<", last);
      if (lt === -1) lt = length;
    } else if (at === gt) {
      gt = text.indexOf(">", last);
      if (gt === -1) gt = length;
    } else {
      cr = text.indexOf("\\r", last);
      if (cr === -1) cr = length;
    }
  }
  return out + text.slice(last);
}`,
  ],
  [
    "attribute-slow",
    `
function escapeAttributeSlow(value: string): string {
  const length = value.length;
  let amp = value.indexOf("&");
  if (amp === -1) amp = length;
  let lt = value.indexOf("<");
  if (lt === -1) lt = length;
  let quote = value.indexOf('"');
  if (quote === -1) quote = length;
  let tab = value.indexOf("\\t");
  if (tab === -1) tab = length;
  let lf = value.indexOf("\\n");
  if (lf === -1) lf = length;
  let cr = value.indexOf("\\r");
  if (cr === -1) cr = length;
  let out = "";
  let last = 0;
  for (;;) {
    let at = amp;
    let reference = "&amp;";
    if (lt < at) {
      at = lt;
      reference = "&lt;";
    }
    if (quote < at) {
      at = quote;
      reference = "&quot;";
    }
    if (tab < at) {
      at = tab;
      reference = "&#9;";
    }
    if (lf < at) {
      at = lf;
      reference = "&#10;";
    }
    if (cr < at) {
      at = cr;
      reference = "&#13;";
    }
    if (at === length) break;
    out += value.slice(last, at) + reference;
    last = at + 1;
    if (at === amp) {
      amp = value.indexOf("&", last);
      if (amp === -1) amp = length;
    } else if (at === lt) {
      lt = value.indexOf("<", last);
      if (lt === -1) lt = length;
    } else if (at === quote) {
      quote = value.indexOf('"', last);
      if (quote === -1) quote = length;
    } else if (at === tab) {
      tab = value.indexOf("\\t", last);
      if (tab === -1) tab = length;
    } else if (at === lf) {
      lf = value.indexOf("\\n", last);
      if (lf === -1) lf = length;
    } else {
      cr = value.indexOf("\\r", last);
      if (cr === -1) cr = length;
    }
  }
  return out + value.slice(last);
}`,
  ],
];
variants.acm = [...AC, ...MEMO];
// acm, then the rope flattened before returning: charCodeAt on a cons string flattens it in
// place (one copy, which the consumer would otherwise make), so the result retains ~1× its
// length instead of one ConsString per piece.
variants.acmf = [
  ...AC,
  ...MEMO,
  (source) =>
    source.replace(
      "    const out = write(input, maxDepth);\n    return options?.declaration === true ? DECLARATION + out : out;",
      "    const written = write(input, maxDepth);\n    const out = options?.declaration === true ? DECLARATION + written : written;\n    if (out.charCodeAt(0) === 0) return out;\n    return out;",
    ),
];

mkdirSync("spikes/serialize/gen", { recursive: true });
for (const [name, swaps] of Object.entries(variants)) {
  let source = base.replaceAll('"../../src/', '"../../../src/');
  for (const item of swaps) {
    if (typeof item === "function") {
      const before = source;
      source = item(source);
      if (source === before) throw new Error(`${name}: transform changed nothing`);
    } else source = swap(source, item[0], item[1]);
  }
  writeFileSync(`spikes/serialize/gen/${name}.ts`, `// Generated by spikes/serialize/variants.mjs (${name}). Do not edit.\n${source}`);
}
console.log(Object.keys(variants).join(" "));
