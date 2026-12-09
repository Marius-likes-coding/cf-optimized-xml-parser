/**
 * Remote benchmark Worker (wrangler.toml), deployed by hand and timed from outside. The paired
 * checks (scripts/bench-remote.mjs) deploy generated Workers of their own instead.
 *
 * GET /run?fixture=<name>&count=<n>                parse the fixture n times, then respond
 * GET /run?fixture=<name>&count=<n>&op=serialize   serialize its tree n times (the tree is
 *                                                  parsed once per isolate, on the first request)
 * GET /health
 * GET /fixtures
 *
 * Deployed Workers never count JavaScript execution in performance.now() or Date.now():
 * the clock moves only by time spent waiting on I/O, even across a fetch (probed in
 * production, 2026-09-26). Nothing in here can time parse() or serialize(), so the client times
 * each request and subtracts a count=0 request with the same op, which leaves their time.
 */
import { FIXTURES, MATRIX } from "./bench-fixtures.js";
import { parse, serialize } from "./index.js";
import type { XmlDocument } from "./types.js";

/** Sanity cap only; the client sizes `count` so each request stays well under the CPU limit. */
const MAX_COUNT = 2 ** 20;

/** Built once per isolate, so count=0 and count=n requests do the same non-parse work. */
const built = new Map<string, string>();

function fixture(name: string): string | undefined {
  const build = FIXTURES[name] ?? MATRIX[name];
  if (build === undefined) return undefined;
  let xml = built.get(name);
  if (xml === undefined) {
    xml = build();
    built.set(name, xml);
  }
  return xml;
}

/** Parsed once per isolate and fixture, so count=0 and count=n serialize requests match too. */
const trees = new Map<string, XmlDocument>();

function tree(name: string, xml: string): XmlDocument {
  let document = trees.get(name);
  if (document === undefined) {
    document = parse(xml);
    trees.set(name, document);
  }
  return document;
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({ ok: true, version: "remote-bench-v4" });
    }

    if (url.pathname === "/fixtures") {
      return Response.json({ fixtures: [...Object.keys(FIXTURES), ...Object.keys(MATRIX)] });
    }

    if (url.pathname === "/run") {
      const name = url.searchParams.get("fixture") ?? "";
      const count = Number(url.searchParams.get("count") ?? "0");
      const xml = fixture(name);
      if (xml === undefined) {
        return Response.json({ error: `unknown fixture: ${name}` }, { status: 400 });
      }
      if (!Number.isInteger(count) || count < 0 || count > MAX_COUNT) {
        return Response.json({ error: `count must be 0..${MAX_COUNT}` }, { status: 400 });
      }
      const op = url.searchParams.get("op") ?? "parse";
      if (op === "serialize") {
        const document = tree(name, xml);
        let length = 0;
        for (let index = 0; index < count; index++) length = serialize(document).length;
        return Response.json({ fixture: name, bytes: xml.length, count, op, length });
      }
      if (op !== "parse") return Response.json({ error: `unknown op: ${op}` }, { status: 400 });
      for (let index = 0; index < count; index++) parse(xml);
      return Response.json({ fixture: name, bytes: xml.length, count });
    }

    return Response.json({ error: "not found" }, { status: 404 });
  },
};
