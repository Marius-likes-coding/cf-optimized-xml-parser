/* eslint-disable unicorn/prefer-code-point -- UTF-16 code units, like the parser. */
/**
 * S6 baseline serializer (spike, never shipped; research/spikes/s6-serializer.md). Compact
 * output, `declaration`, `maxDepth` and every check of the plan. Variants are generated from this
 * file by spikes/serialize/variants.mjs, which swaps one `//#region` at a time, so each variant is
 * a full copy: variants that shared a function would share its V8 feedback in the bench Worker.
 *
 * Regions: name-check (S6c), text-check and attribute-check (S6a fast path), text-slow and
 * attribute-slow (S6a slow path), write (S6b output building).
 */
import { parse } from "../../src/index.js";
import type { XmlDocument, XmlElement, XmlNode } from "../../src/types.js";

/** Bench hook (scripts/bench-lib.mjs): the tree a timed call serializes, built untimed. */
export function prepare(xml: string): XmlDocument {
  return parse(xml);
}

/** XML 1.0 (5th ed.) §2.3 Name, the parser's NAME_RE. Sticky; used with test() only. */
const NAME_RE =
  /[:A-Z_a-zÀ-ÖØ-öø-˿Ͱ-ͽͿ-῿‌-‍⁰-↏Ⰰ-⿯、-퟿豈-﷏ﷰ-�\u{10000}-\u{EFFFF}][\w.:·À-ÖØ-öø-ͽͿ-῿‌-‍‿-⁀⁰-↏Ⰰ-⿯、-퟿豈-﷏ﷰ-�\u{10000}-\u{EFFFF}-]*/uy;

const DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';

function isName(name: string): boolean {
  NAME_RE.lastIndex = 0;
  return NAME_RE.test(name) && NAME_RE.lastIndex === name.length;
}

function invalid(message: string): never {
  throw new TypeError(message);
}

const lists: XmlNode[][] = [[""]];
const indexes: number[] = [0];
const open: XmlElement[] = [{ name: "", attrs: null, children: null }];
const single: XmlNode[] = [""];
/** Attribute names of the current element once it has more than 16 (duplicate check). */
const seenAttributes = new Set<string>();

//#region name-check
/**
 * Names this call already checked, by a hash of length and first and last character. Parsed
 * trees reuse one string per repeated name (the parser's name cache), so most hits are a pointer
 * compare. Emptied at the end of every call: cached slices would keep the input alive.
 */
const nameCache: (string | null)[] = Array.from({ length: 256 }, () => null);
const usedNameSlots: number[] = [0];

function checkName(name: string, what: string): void {
  const slot =
    ((name.length << 4) ^ name.charCodeAt(0) ^ (name.charCodeAt(name.length - 1) << 2)) & 255;
  if (nameCache[slot] === name) return;
  if (typeof name !== "string" || !isName(name)) invalid(`invalid ${what} name`);
  if (nameCache[slot] === null) usedNameSlots.push(slot);
  nameCache[slot] = name;
}

function resetNames(): void {
  while (usedNameSlots.length > 0) nameCache[usedNameSlots.pop() as number] = null;
}
//#endregion name-check

//#region text-check
/** Text as character data: `& < >` and CR escaped; whitespace-only text keeps one reference. */
function escapeText(text: string): string {
  if (
    text.indexOf("&") === -1 &&
    text.indexOf("<") === -1 &&
    text.indexOf(">") === -1 &&
    text.indexOf("\r") === -1
  ) {
    const c = text.charCodeAt(0);
    if (c !== 32 && c !== 10 && c !== 9) return text;
    return whitespaceText(text);
  }
  return escapeTextSlow(text);
}
//#endregion text-check

/**
 * Text that starts with whitespace: if it is all whitespace, the parser would drop it, so its
 * first character becomes a character reference. (CR never gets here: it is always escaped.)
 */
function whitespaceText(text: string): string {
  for (let index = 1; index < text.length; index++) {
    const c = text.charCodeAt(index);
    if (c !== 32 && c !== 10 && c !== 9) return text;
  }
  return `&#${String(text.charCodeAt(0))};${text.slice(1)}`;
}

//#region text-slow
function escapeTextSlow(text: string): string {
  let out = "";
  let last = 0;
  for (let index = 0; index < text.length; index++) {
    const c = text.charCodeAt(index);
    let reference: string;
    if (c === 38) reference = "&amp;";
    else if (c === 60) reference = "&lt;";
    else if (c === 62) reference = "&gt;";
    else if (c === 13) reference = "&#13;";
    else continue;
    out += text.slice(last, index) + reference;
    last = index + 1;
  }
  return out + text.slice(last);
}
//#endregion text-slow

//#region attribute-check
/** Attribute value: `& < "` escaped, and tab, LF and CR as references (the parser turns literal ones into spaces). */
function escapeAttribute(value: string): string {
  if (
    value.indexOf("&") === -1 &&
    value.indexOf("<") === -1 &&
    value.indexOf('"') === -1 &&
    value.indexOf("\n") === -1 &&
    value.indexOf("\t") === -1 &&
    value.indexOf("\r") === -1
  )
    return value;
  return escapeAttributeSlow(value);
}
//#endregion attribute-check

//#region attribute-slow
function escapeAttributeSlow(value: string): string {
  let out = "";
  let last = 0;
  for (let index = 0; index < value.length; index++) {
    const c = value.charCodeAt(index);
    let reference: string;
    if (c === 38) reference = "&amp;";
    else if (c === 60) reference = "&lt;";
    else if (c === 34) reference = "&quot;";
    else if (c === 9) reference = "&#9;";
    else if (c === 10) reference = "&#10;";
    else if (c === 13) reference = "&#13;";
    else continue;
    out += value.slice(last, index) + reference;
    last = index + 1;
  }
  return out + value.slice(last);
}
//#endregion attribute-slow

/** A comment or PI (`name` starts with "#" or "?"). Rare, so outside the hot loop. */
function markup(node: XmlElement): string {
  const name = node.name;
  const data = node.children;
  if (typeof data !== "string") return invalid("comment and processing instruction data must be a string");
  if (node.attrs !== null) invalid("comments and processing instructions have no attributes");
  if (name === "#comment") {
    if (data.includes("--") || data.endsWith("-")) invalid('comment contains "--" or ends with "-"');
    return `<!--${data}-->`;
  }
  if (name.charCodeAt(0) !== 63) invalid("invalid node name");
  const target = name.slice(1);
  if (!isName(target)) invalid("invalid processing instruction target");
  if (target.length === 3 && target.toLowerCase() === "xml")
    invalid('processing instruction target "xml" is reserved');
  if (data.includes("?>")) invalid('processing instruction data contains "?>"');
  return data.length === 0 ? `<?${target}?>` : `<?${target} ${data}?>`;
}

/** A document's top-level nodes: comments and PIs, and exactly one element, `doc.root`. */
function documentNodes(document: XmlDocument): XmlNode[] {
  const children = document.children;
  if (!Array.isArray(children)) return invalid("document children must be an array");
  let elements = 0;
  for (const node of children) {
    if (typeof node === "string") invalid("text outside the root element");
    const first = node.name.charCodeAt(0);
    if (first !== 35 && first !== 63) {
      if (node !== document.root) invalid("the document's element must be doc.root");
      elements++;
    }
  }
  if (elements !== 1) invalid(elements === 0 ? "no root element" : "more than one root element");
  return children;
}

function attributes(attrs: string[]): string {
  const length = attrs.length;
  if ((length & 1) !== 0) invalid("attrs must hold name/value pairs");
  let out = "";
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
    out += ` ${name}="${escapeAttribute(value)}"`;
  }
  return out;
}

//#region write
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
  let out = "";
  let depth = 0;
  let index = 0;
  for (;;) {
    if (index < list.length) {
      const node = list[index++] as XmlNode;
      if (typeof node === "string") {
        out += escapeText(node);
        continue;
      }
      const name = node.name;
      const first = name.charCodeAt(0);
      if (first === 35 || first === 63) {
        out += markup(node as XmlElement);
        continue;
      }
      if (depth === maxDepth) throw new RangeError("nesting deeper than maxDepth (or a cycle)");
      checkName(name, "element");
      const attrs = node.attrs;
      out += attrs === null ? `<${name}` : `<${name}${attributes(attrs)}`;
      const children = node.children;
      if (children === null) {
        out += "/>";
        continue;
      }
      if (typeof children === "string") {
        out += `>${escapeText(children)}</${name}>`;
        continue;
      }
      if (!Array.isArray(children)) invalid("children must be null, a string or an array");
      out += ">";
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
    out += `</${(open[depth] as XmlElement).name}>`;
    list = lists[depth] as XmlNode[];
    index = indexes[depth] as number;
  }
  lists.length = 0;
  indexes.length = 0;
  open.length = 0;
  single[0] = "";
  resetNames();
  return out;
}
//#endregion write

function reset(): void {
  lists.length = 0;
  indexes.length = 0;
  open.length = 0;
  single[0] = "";
  seenAttributes.clear();
  resetNames();
}

export interface SerializeOptions {
  declaration?: boolean;
  maxDepth?: number;
}

export function serialize(input: XmlDocument | XmlNode, options?: SerializeOptions): string {
  const maxDepth = options?.maxDepth ?? 256;
  try {
    const out = write(input, maxDepth);
    return options?.declaration === true ? DECLARATION + out : out;
  } catch (error) {
    reset();
    throw error;
  }
}

const encoder = new TextEncoder();

/** S6b consumer: what serializeToBytes (and a Response body) does with the string. */
export function bytes(input: XmlDocument | XmlNode): Uint8Array {
  return encoder.encode(serialize(input));
}
