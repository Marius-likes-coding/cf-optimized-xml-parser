/* eslint-disable unicorn/prefer-code-point -- UTF-16 code units, like the parser. */
/**
 * The serializer. Design and measurements: research/spikes/s6-serializer.md.
 *
 * - The contract: for every tree parse() returns, `parse(serialize(tree))` deep-equals it. A tree
 *   that can't be written as well-formed XML throws (TypeError; RangeError for depth), so nothing
 *   a caller puts in a tree can inject markup.
 * - One walk over the tree with module-level stacks, no recursion: depth is bounded by maxDepth,
 *   which also stops cycles.
 * - Each string is checked with one regex test(); only strings that need escaping take the
 *   outlined slow path, which jumps between special characters with memoized indexOf searches.
 * - Output is built with `+=` and flattened before returning: the rope would hold one ConsString
 *   per piece (2–4× the output's size), and a Response or TextEncoder makes that copy anyway.
 * - Indented output has its own walk, so compact output doesn't pay for it. It adds whitespace only
 *   between markup in element-only content, which the parser drops again; an element with text
 *   among its children is written inline with everything inside it.
 */
import { limit } from "./limit.js";
import { NAME_RE } from "./names.js";
import type { SerializeOptions, XmlDocument, XmlElement, XmlNode } from "./types.js";

const DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';
/** Valid `indent` values: spaces and tabs only, so indentation is whitespace the parser drops. */
const INDENT = /^[\t ]*$/;
/** `inline` value of the indented walk while it is in element-only content: above any depth. */
const NOT_INLINE = 0x3f_ff_ff_ff;
/** Characters text must escape: markup, and CR, which the parser would turn into LF. */
const TEXT_SPECIAL = /[&<>\r]/;
/** Characters attribute values must escape: also the quote, and tab/LF, which become spaces. */
const ATTRIBUTE_SPECIAL = /[&<"\t\n\r]/;

const lists: XmlNode[][] = [[""]];
const indexes: number[] = [0];
const open: XmlElement[] = [{ name: "", attrs: null, children: null }];
const single: XmlNode[] = [""];
/**
 * Names checked in this call. Parsed trees repeat a few names many times, so most checks are a
 * Set lookup instead of a NAME_RE test (S6c). Emptied at the end of every call: kept names are
 * slices that would keep their input alive.
 */
const checkedNames = new Set<string>();
/**
 * Attribute names of the current element once it has more than 16 (duplicate check). Emptied at
 * the end of every call, like `checkedNames`.
 */
const seenAttributes = new Set<string>();
/** Line starts of the indented walk: `pads[depth]` is "\n" plus `indent` `depth` times. */
const pads: string[] = [];
let encoder: TextEncoder | undefined;
/** Written so the flattening charCodeAt below can't be dropped as unused. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- a store the compiler must keep
let firstCode = 0;

function invalid(message: string): never {
  throw new TypeError(message);
}

function isName(name: string): boolean {
  NAME_RE.lastIndex = 0;
  return NAME_RE.test(name) && NAME_RE.lastIndex === name.length;
}

function checkName(name: string, what: string): void {
  if (checkedNames.has(name)) return;
  if (typeof name !== "string" || !isName(name)) invalid(`invalid ${what} name`);
  checkedNames.add(name);
}

/** Text as character data: `& < >` and CR escaped; whitespace-only text keeps one reference. */
function escapeText(text: string): string {
  if (!TEXT_SPECIAL.test(text)) {
    const c = text.charCodeAt(0);
    if (c !== 32 && c !== 10 && c !== 9) return text;
    return whitespaceText(text);
  }
  return escapeTextSlow(text);
}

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

/** Escapes text that has a special character, jumping between them with indexOf (S6a). */
function escapeTextSlow(text: string): string {
  const length = text.length;
  let amp = text.indexOf("&");
  if (amp === -1) amp = length;
  let lt = text.indexOf("<");
  if (lt === -1) lt = length;
  let gt = text.indexOf(">");
  if (gt === -1) gt = length;
  let cr = text.indexOf("\r");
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
    // eslint-disable-next-line unicorn/prefer-switch -- the measured shape (S6a)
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
      cr = text.indexOf("\r", last);
      if (cr === -1) cr = length;
    }
  }
  return out + text.slice(last);
}

/** An attribute value for `"…"`: `& < "` escaped, tab, LF and CR as character references. */
function escapeAttribute(value: string): string {
  if (!ATTRIBUTE_SPECIAL.test(value)) return value;
  return escapeAttributeSlow(value);
}

function escapeAttributeSlow(value: string): string {
  const length = value.length;
  let amp = value.indexOf("&");
  if (amp === -1) amp = length;
  let lt = value.indexOf("<");
  if (lt === -1) lt = length;
  let quote = value.indexOf('"');
  if (quote === -1) quote = length;
  let tab = value.indexOf("\t");
  if (tab === -1) tab = length;
  let lf = value.indexOf("\n");
  if (lf === -1) lf = length;
  let cr = value.indexOf("\r");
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
    // eslint-disable-next-line unicorn/prefer-switch -- the measured shape (S6a)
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
      tab = value.indexOf("\t", last);
      if (tab === -1) tab = length;
    } else if (at === lf) {
      lf = value.indexOf("\n", last);
      if (lf === -1) lf = length;
    } else {
      cr = value.indexOf("\r", last);
      if (cr === -1) cr = length;
    }
  }
  return out + value.slice(last);
}

/** A comment or PI (`name` starts with "#" or "?"). A few per document, so outside the walk. */
function markup(node: XmlElement): string {
  const name = node.name;
  const data = node.children;
  if (typeof data !== "string") {
    return invalid("comment and processing instruction data must be a string");
  }
  if (node.attrs !== null) invalid("comments and processing instructions have no attributes");
  if (name === "#comment") {
    if (data.includes("--") || data.endsWith("-"))
      invalid('comment contains "--" or ends with "-"');
    return `<!--${data}-->`;
  }
  if (name.charCodeAt(0) !== 63) invalid('invalid node name (only "#comment" may start with "#")');
  const target = name.slice(1);
  if (!isName(target)) invalid("invalid processing instruction target");
  if (target.length === 3 && target.toLowerCase() === "xml") {
    invalid('processing instruction target "xml" is reserved');
  }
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

function attributes(list: string[]): string {
  if (!Array.isArray(list)) return invalid("attrs must be null or an array");
  const length = list.length;
  if ((length & 1) !== 0) invalid("attrs must hold name/value pairs");
  let out = "";
  for (let index = 0; index < length; index += 2) {
    const name = list[index] as string;
    const value = list[index + 1] as string;
    checkName(name, "attribute");
    if (typeof value !== "string") invalid("attribute values must be strings");
    // Duplicates: a linear scan up to 16 attributes, a Set beyond (as in the parser).
    if (length <= 32) {
      for (let k = 0; k < index; k += 2) if (list[k] === name) invalid("duplicate attribute");
    } else {
      if (index === 0) seenAttributes.clear();
      if (seenAttributes.has(name)) invalid("duplicate attribute");
      seenAttributes.add(name);
    }
    out += ` ${name}="${escapeAttribute(value)}"`;
  }
  return out;
}

/** The walk: nodes of the current list in order; an element with children pushes a frame. */
function serializeTree(input: XmlDocument | XmlNode, maxDepth: number): string {
  let list: XmlNode[];
  if (typeof input === "string") {
    single[0] = input;
    list = single;
  } else if ((input as Partial<XmlElement>).name === undefined) {
    list = documentNodes(input as XmlDocument);
  } else {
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
        out += markup(node);
        continue;
      }
      if (depth === maxDepth) throw new RangeError("nesting deeper than maxDepth (or a cycle)");
      checkName(name, "element");
      const attributeList = node.attrs;
      out += attributeList === null ? `<${name}` : `<${name}${attributes(attributeList)}`;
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
      open[depth] = node;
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
  // resetSerializer() inlined, for the parser's reason: a small helper that runs once per call
  // has no type feedback when the top tier compiles this function, and deoptimizes it.
  lists.length = 0;
  indexes.length = 0;
  open.length = 0;
  single[0] = "";
  checkedNames.clear();
  seenAttributes.clear();
  return out;
}

function hasText(children: XmlNode[]): boolean {
  for (const child of children) if (typeof child === "string") return true;
  return false;
}

function pad(depth: number, indent: string): string {
  let line = pads[depth];
  if (line === undefined) {
    line = pad(depth - 1, indent) + indent;
    pads[depth] = line;
  }
  return line;
}

/**
 * The walk of `serializeTree`, plus a line break and indentation before every node of
 * element-only content and before the end tag that closes it. `inline` is the depth of the
 * outermost list with text in it; from there down, nothing is added, so text stays exactly as
 * it is.
 */
function serializeIndented(input: XmlDocument | XmlNode, maxDepth: number, indent: string): string {
  let list: XmlNode[];
  if (typeof input === "string") {
    single[0] = input;
    list = single;
  } else if ((input as Partial<XmlElement>).name === undefined) {
    list = documentNodes(input as XmlDocument);
  } else {
    single[0] = input as XmlNode;
    list = single;
  }
  pads[0] = "\n";
  let out = "";
  let depth = 0;
  let index = 0;
  let inline = NOT_INLINE;
  for (;;) {
    if (index < list.length) {
      const node = list[index++] as XmlNode;
      // Top-level nodes go on lines of their own, the first one without a line break before it.
      if (depth < inline && (depth !== 0 || index !== 1)) out += pad(depth, indent);
      if (typeof node === "string") {
        out += escapeText(node);
        continue;
      }
      const name = node.name;
      const first = name.charCodeAt(0);
      if (first === 35 || first === 63) {
        out += markup(node);
        continue;
      }
      if (depth === maxDepth) throw new RangeError("nesting deeper than maxDepth (or a cycle)");
      checkName(name, "element");
      const attributeList = node.attrs;
      out += attributeList === null ? `<${name}` : `<${name}${attributes(attributeList)}`;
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
      open[depth] = node;
      depth++;
      list = children;
      index = 0;
      if (depth < inline && hasText(children)) inline = depth;
      continue;
    }
    if (depth === 0) break;
    if (depth < inline) {
      if (list.length > 0) out += pad(depth - 1, indent);
    } else if (depth === inline) {
      inline = NOT_INLINE;
    }
    depth--;
    out += `</${(open[depth] as XmlElement).name}>`;
    list = lists[depth] as XmlNode[];
    index = indexes[depth] as number;
  }
  lists.length = 0;
  indexes.length = 0;
  open.length = 0;
  single[0] = "";
  checkedNames.clear();
  seenAttributes.clear();
  pads.length = 0;
  return out;
}

/** Drops every reference the module-level state holds, after a thrown error. */
function resetSerializer(): void {
  lists.length = 0;
  indexes.length = 0;
  open.length = 0;
  single[0] = "";
  checkedNames.clear();
  seenAttributes.clear();
  pads.length = 0;
}

/**
 * Writes a document or a node as XML. For any document `parse()` returns,
 * `parse(serialize(doc))` deep-equals it, with any options. Throws TypeError for a tree that
 * can't be written as well-formed XML (invalid names, duplicate attributes, "--" in a comment,
 * "?>" in a processing instruction, text or a second element outside the root, malformed nodes),
 * and RangeError for nesting deeper than `maxDepth` (also a cyclic tree) and for invalid options.
 */
export function serialize(input: XmlDocument | XmlNode, options?: SerializeOptions): string {
  const maxDepth = limit(options?.maxDepth, 256, "maxDepth");
  const indent = options?.indent;
  const indented = indent !== undefined && indent !== "";
  if (indented && (typeof indent !== "string" || !INDENT.test(indent))) {
    throw new RangeError("indent must be a string of spaces and tabs");
  }
  let out: string;
  try {
    out = indented ? serializeIndented(input, maxDepth, indent) : serializeTree(input, maxDepth);
  } catch (error) {
    resetSerializer();
    throw error;
  }
  if (options?.declaration === true) out = indented ? `${DECLARATION}\n${out}` : DECLARATION + out;
  // Flattens the rope in place (research/spikes/s6-serializer.md, memory).
  firstCode = out.charCodeAt(0);
  return out;
}

/**
 * `serialize()` encoded as UTF-8, the encoding the declaration names. Lone surrogates become
 * U+FFFD, as with `TextEncoder`.
 */
export function serializeToBytes(
  input: XmlDocument | XmlNode,
  options?: SerializeOptions,
): Uint8Array {
  encoder ??= new TextEncoder();
  return encoder.encode(serialize(input, options));
}
