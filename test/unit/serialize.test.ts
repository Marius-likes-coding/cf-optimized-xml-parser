import { describe, expect, it } from "vitest";
import { FIXTURES, MATRIX } from "../../src/bench-fixtures.js";
import {
  parse,
  serialize,
  serializeToBytes,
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

/** parse(serialize(doc)) must give back the same tree, with every option and as bytes. */
function roundTrip(xml: string, maxDepth = 256): void {
  const doc = parse(xml, { maxDepth });
  expect(parse(serialize(doc, { maxDepth }), { maxDepth })).toEqual(doc);
  expect(parse(serialize(doc, { declaration: true, maxDepth }), { maxDepth })).toEqual(doc);
  expect(parse(serialize(doc, { indent: "  ", maxDepth }), { maxDepth })).toEqual(doc);
  expect(
    parse(serializeToBytes(doc, { indent: "\t", declaration: true, maxDepth }), { maxDepth }),
  ).toEqual(doc);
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

describe("serialize: indent", () => {
  const xml =
    '<!--c--><?pi d?><feed a="1"><title>T &amp; U</title><entry><id>1</id><!--n--><p>mixed <b>bold</b><i><x/></i> tail</p><e/></entry></feed>';

  it("puts element-only content on indented lines and writes mixed content inline", () => {
    expect(serialize(parse(xml), { indent: "  ", declaration: true })).toBe(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        "<!--c-->",
        "<?pi d?>",
        '<feed a="1">',
        "  <title>T &amp; U</title>",
        "  <entry>",
        "    <id>1</id>",
        "    <!--n-->",
        "    <p>mixed <b>bold</b><i><x/></i> tail</p>",
        "    <e/>",
        "  </entry>",
        "</feed>",
      ].join("\n"),
    );
  });

  it("indents with tabs, and fragments too", () => {
    const { root } = parse("<a><b><c/></b></a>");
    expect(serialize(root, { indent: "\t" })).toBe("<a>\n\t<b>\n\t\t<c/>\n\t</b>\n</a>");
    expect(serialize("a & b", { indent: "  " })).toBe("a &amp; b");
    expect(serialize(comment("c"), { indent: "  " })).toBe("<!--c-->");
  });

  it("keeps text exactly, also whitespace-only text and text deep inside mixed content", () => {
    const tree = element("a", null, [
      element("b", null, [element("c", null, [" "])]),
      element("d", null, ["x", element("e", null, [element("f")]), " "]),
    ]);
    expect(serialize(tree, { indent: "  " })).toBe(
      "<a>\n  <b>\n    <c>&#32;</c>\n  </b>\n  <d>x<e><f/></e>&#32;</d>\n</a>",
    );
  });

  it("writes an empty children array as an empty element", () => {
    expect(serialize(element("a", null, [element("b", null, [])]), { indent: " " })).toBe(
      "<a>\n <b></b>\n</a>",
    );
  });

  it("treats an empty indent as compact output", () => {
    const doc = parse(xml);
    expect(serialize(doc, { indent: "", declaration: true })).toBe(
      serialize(doc, { declaration: true }),
    );
  });

  it("accepts only spaces and tabs", () => {
    for (const indent of ["\n", " x", "\u00A0", 2, null]) {
      expect(() => serialize(element("a"), { indent: indent as string })).toThrow(RangeError);
    }
  });

  it("round-trips a 300-deep tree", () => {
    const depth = 300;
    const doc = parse(`${"<a>".repeat(depth)}x${"</a>".repeat(depth)}`, { maxDepth: depth });
    const out = serialize(doc, { indent: " ", maxDepth: depth });
    expect(out.split("\n")).toHaveLength(2 * depth - 1);
    expect(serialize(parse(out, { maxDepth: depth }), { maxDepth: depth })).toBe(
      serialize(doc, { maxDepth: depth }),
    );
  });
});

describe("serializeToBytes", () => {
  it("returns the UTF-8 of serialize()", () => {
    const doc = parse("<a t='ü'>€ 😀<b/></a>");
    for (const options of [undefined, { indent: "  ", declaration: true }]) {
      expect(serializeToBytes(doc, options)).toEqual(
        new TextEncoder().encode(serialize(doc, options)),
      );
    }
  });

  it("writes a lone surrogate as U+FFFD", () => {
    expect([...serializeToBytes(element("a", null, "\uD800"))]).toEqual([
      ...new TextEncoder().encode("<a>\uFFFD</a>"),
    ]);
  });

  it("throws like serialize()", () => {
    expect(() => serializeToBytes(element("a b"))).toThrow(TypeError);
    expect(() => serializeToBytes(element("a"), { indent: "x" })).toThrow(RangeError);
  });
});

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
  it("runs once per kind of output and leaves the serializer working", () => {
    expect(() => {
      warmupSerializer();
      warmupSerializer();
      warmupSerializer({ indent: "  " });
      warmupSerializer({ indent: "\t" });
    }).not.toThrow();
    expect(serialize(element("a", ["b", "1"], "c"))).toBe('<a b="1">c</a>');
    expect(serialize(element("a", null, [element("b")]), { indent: " " })).toBe("<a>\n <b/>\n</a>");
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
