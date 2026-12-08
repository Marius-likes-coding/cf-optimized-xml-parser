import { describe, expect, it } from "vitest";
import { FIXTURES, MATRIX } from "../../src/bench-fixtures.js";
import {
  parse,
  serialize,
  warmupSerializer,
  type XmlDocument,
  type XmlElement,
  type XmlNode,
} from "../../src/index.js";
import {
  SERIALIZER_WARMUP_ONE_BYTE,
  SERIALIZER_WARMUP_TWO_BYTE,
} from "../../src/warmup-serializer.js";
import { WARMUP_ONE_BYTE, WARMUP_TWO_BYTE } from "../../src/warmup.js";

const element = (
  name: string,
  attrs: string[] | null = null,
  children: XmlElement["children"] = null,
): XmlElement => ({ name, attrs, children });
const comment = (data: string): XmlNode => ({ name: "#comment", attrs: null, children: data });
const pi = (target: string, data: string): XmlNode => ({
  name: `?${target}`,
  attrs: null,
  children: data,
});
/** A tree the type system wouldn't allow, as JavaScript callers can build. */
const loose = (value: unknown): XmlNode => value as XmlNode;

/** parse(serialize(doc)) must give back the same tree. */
function roundTrip(xml: string, maxDepth = 256): void {
  const doc = parse(xml, { maxDepth });
  const out = serialize(doc, { maxDepth });
  expect(parse(out, { maxDepth })).toEqual(doc);
  expect(parse(serialize(doc, { declaration: true, maxDepth }), { maxDepth })).toEqual(doc);
}

describe("serialize: round trip", () => {
  it("gives back every generated fixture", () => {
    for (const [name, build] of [...Object.entries(MATRIX), ...Object.entries(FIXTURES)]) {
      if (name === "large-5mb") continue;
      roundTrip(build());
    }
  });

  it("gives back both parser warm-up documents and both serializer warm-up documents", () => {
    for (const xml of [
      WARMUP_ONE_BYTE,
      WARMUP_TWO_BYTE,
      SERIALIZER_WARMUP_ONE_BYTE,
      SERIALIZER_WARMUP_TWO_BYTE,
    ]) {
      roundTrip(xml);
    }
  });

  it("keeps characters that came from references", () => {
    roundTrip(
      `<a t="&#9;&#10;&#13; &quot;&lt;&amp;'>">&#13;x&#13;<b>]]&gt;</b><c>&#xD;&#xA;</c></a>`,
    );
  });

  it("keeps whitespace-only text that came from references", () => {
    const doc = parse("<a><b>&#32;</b><c>&#x20; &#x20;</c><d>&#10;</d><e>&#9;x</e></a>");
    expect(serialize(doc)).toBe("<a><b>&#32;</b><c>&#32;  </c><d>&#10;</d><e>\tx</e></a>");
    roundTrip("<a><b>&#32;</b><c>&#x20; &#x20;</c><d>&#10;</d></a>");
  });

  it("handles a 10,000-deep tree without recursion", () => {
    // Compared as strings: a recursive deep-equality check would overflow the stack itself.
    const depth = 10_000;
    const xml = `${"<a>".repeat(depth)}x${"</a>".repeat(depth)}`;
    const out = serialize(parse(xml, { maxDepth: depth }), { maxDepth: depth });
    expect(out).toBe(xml);
    expect(serialize(parse(out, { maxDepth: depth }), { maxDepth: depth })).toBe(xml);
  });
});

describe("serialize: output", () => {
  it("writes compact markup in document order", () => {
    const xml =
      '<!--c--><?pi data?><r a="1" b="2"><e/><t>text</t>mixed<b>bold</b>tail<!--in--><?p?></r><!--end-->';
    expect(serialize(parse(xml))).toBe(xml);
  });

  it("escapes text", () => {
    expect(serialize(element("a", null, `<&>"'\r]]>`))).toBe("<a>&lt;&amp;&gt;\"'&#13;]]&gt;</a>");
  });

  it("escapes attribute values with double quotes", () => {
    expect(serialize(element("a", ["v", `a"b<c&d\te\nf\rg'h>`]))).toBe(
      `<a v="a&quot;b&lt;c&amp;d&#9;e&#10;f&#13;g'h>"/>`,
    );
  });

  it("writes PIs with and without data, and comments", () => {
    expect(serialize(element("a", null, [pi("x", "y z"), pi("e", ""), comment(" c ")]))).toBe(
      "<a><?x y z?><?e?><!-- c --></a>",
    );
  });

  it("writes fragments: an element, a text, a comment", () => {
    expect(serialize(element("a", ["x", "1"], "t"))).toBe('<a x="1">t</a>');
    expect(serialize("a & b")).toBe("a &amp; b");
    expect(serialize(comment("c"))).toBe("<!--c-->");
  });

  it("adds the XML declaration on request", () => {
    expect(serialize(parse("<a/>"), { declaration: true })).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><a/>',
    );
  });

  it("writes characters above U+00FF as they are", () => {
    expect(serialize(element("ü:ñ", ["ζ", "“2”"], "€ 😀"))).toBe('<ü:ñ ζ="“2”">€ 😀</ü:ñ>');
  });

  it("treats __proto__ as an ordinary name", () => {
    const out = serialize(element("__proto__", ["__proto__", "x", "constructor", "y"]));
    expect(out).toBe('<__proto__ __proto__="x" constructor="y"/>');
    expect(parse(out).root.attrs).toEqual(["__proto__", "x", "constructor", "y"]);
  });
});

const throwsType = (input: unknown): void => {
  expect(() => serialize(input as XmlNode)).toThrow(TypeError);
};

describe("serialize: checks", () => {
  it("rejects invalid element and attribute names", () => {
    throwsType(element("a b"));
    throwsType(element(""));
    throwsType(element("1a"));
    throwsType(element("a", ["b c", "1"]));
    throwsType(element("a", ["", "1"]));
    throwsType(element("#other"));
  });

  it("rejects duplicate attributes, also past 16", () => {
    throwsType(element("a", ["b", "1", "b", "2"]));
    const many = Array.from({ length: 17 }, (_, index) => [`a${String(index)}`, "v"]).flat();
    expect(() => serialize(element("a", many))).not.toThrow();
    throwsType(element("a", [...many, "a3", "w"]));
  });

  it("rejects malformed attribute lists and children", () => {
    throwsType(element("a", ["b"]));
    throwsType(loose({ name: "a", attrs: ["b", 1], children: null }));
    throwsType(loose({ name: "a", attrs: { b: "1" }, children: null }));
    throwsType(loose({ name: "a", attrs: null, children: 5 }));
    throwsType(loose({ name: "a", attrs: null }));
    throwsType(loose({ name: "a", attrs: null, children: [null] }));
  });

  it("rejects comments and PIs that can't be written", () => {
    throwsType(comment("a--b"));
    throwsType(comment("a-"));
    throwsType(loose({ name: "#comment", attrs: null, children: null }));
    throwsType(loose({ name: "#comment", attrs: ["a", "1"], children: "c" }));
    throwsType(pi("xml", ""));
    throwsType(pi("XmL", "x"));
    throwsType(pi("", "x"));
    throwsType(pi("a b", "x"));
    throwsType(pi("p", "a?>b"));
  });

  it("rejects documents without exactly one root, with a stale root or with top-level text", () => {
    const a = element("a");
    throwsType({ root: a, children: [] });
    throwsType({ root: a, children: [a, element("b")] });
    throwsType({ root: a, children: [element("b")] });
    throwsType({ root: a, children: ["x", a] });
    throwsType({ root: a, children: null });
  });

  it("throws RangeError past maxDepth and for cycles", () => {
    const doc = parse(`${"<a>".repeat(5)}${"</a>".repeat(5)}`);
    expect(() => serialize(doc, { maxDepth: 4 })).toThrow(RangeError);
    expect(serialize(doc, { maxDepth: 5 })).toBe(`${"<a>".repeat(4)}<a/>${"</a>".repeat(4)}`);
    const cyclic = element("a", null, []);
    (cyclic.children as XmlNode[]).push(cyclic);
    expect(() => serialize(cyclic)).toThrow(RangeError);
  });

  it("validates maxDepth", () => {
    expect(() => serialize(element("a"), { maxDepth: 0 })).toThrow(RangeError);
    expect(() => serialize(element("a"), { maxDepth: 1.5 })).toThrow(RangeError);
  });

  it("works normally after a thrown error", () => {
    const deep = element("a", null, [element("b", null, [element("c", ["x", "1", "x", "2"])])]);
    expect(() => serialize(deep)).toThrow(TypeError);
    expect(serialize(element("a", null, [element("b")]))).toBe("<a><b/></a>");
  });

  it("never writes output that parses to a different tree", () => {
    const hostile: XmlNode[] = [
      element("a", null, ["]]>", "\r\n", "<", "&", "</a>", "<!--"]),
      element("a", ["b", '"><x y="'], null),
      element("a", null, [comment(" <b/> "), pi("p", "<b/> --")]),
    ];
    for (const tree of hostile) {
      const out = serialize(tree);
      const root = parse(out).root;
      expect(root.name).toBe("a");
      expect(serialize(root)).toBe(out);
    }
  });
});

describe("warmupSerializer", () => {
  it("runs once and leaves the serializer working", () => {
    expect(() => {
      warmupSerializer();
      warmupSerializer();
    }).not.toThrow();
    expect(serialize(element("a", ["b", "1"], "c"))).toBe('<a b="1">c</a>');
  });

  // The warm-up only helps if its documents reach every serializer path (research/spikes/
  // s6-serializer.md); these assertions keep them from losing coverage when edited.
  it("uses documents that exercise every serializer path", () => {
    for (const [xml, text] of [
      [SERIALIZER_WARMUP_ONE_BYTE, "café"],
      [SERIALIZER_WARMUP_TWO_BYTE, "“quoted” €"],
    ] as const) {
      const doc: XmlDocument = parse(xml);
      const { root } = doc;
      expect(doc.children.map((node) => (typeof node === "string" ? node : node.name))).toEqual([
        "#comment",
        "?app",
        "?empty",
        "k:root",
        "#comment",
      ]);
      expect(root.attrs).toEqual([
        "xmlns:k",
        "urn:k",
        "a",
        "1",
        "b",
        'x & < " & < "',
        "c",
        "\tt\t\nn\n\rr\r",
        "d",
        text,
      ]);
      const children = root.children as XmlNode[];
      expect(children.map((node) => (typeof node === "string" ? node : node.name))).toEqual([
        "e",
        "g",
        "x",
        "w",
        "e",
        "s",
        "s",
        "m",
        "n",
      ]);
      expect((children[3] as XmlElement).attrs).toHaveLength(36);
      expect((children[4] as XmlElement).children).toBe(`t < > & < > & \r\r ${text}`);
      expect((children[5] as XmlElement).children).toBe(" ");
      expect((children[6] as XmlElement).children).toBe("\t\n ");
      expect((children[7] as XmlElement).children).toEqual([
        "  lead ",
        element("b", null, "bold"),
        ` ${text} `,
        comment(" in "),
        pi("p", "in data"),
        pi("q", ""),
        " tail",
      ]);
    }
  });
});
