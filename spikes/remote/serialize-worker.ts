/**
 * S6d remote check: does the serializer deoptimize and recompile on Cloudflare when the document
 * shape changes, and does a serializer warm-up at module scope prevent it? Each /serialize
 * request serializes one fixture's tree once, so tail's per-request cpuTime shows cold calls and
 * compile spikes. Trees are parsed at module scope (startup, not request CPU). Deploy with
 * `--define WARM:0` (control) or `--define WARM:1`:
 *   npx wrangler deploy --config spikes/remote/serialize.toml --define WARM:0
 *   ENDPOINT=/serialize BENCH_URL=https://… OUT=result.json node spikes/remote/final-run.mjs
 * Restore the real bench Worker afterwards with `npx wrangler deploy` from the repo root.
 */
// @ts-expect-error: wrangler bundles .xml as text modules (see serialize.toml [[rules]])
import RSS from "../../test/fixtures/generated/matrix/rss-ascii.xml";
// @ts-expect-error: as above
import SVG from "../../test/fixtures/generated/matrix/svg.xml";
// @ts-expect-error: as above
import SOAP from "../../test/fixtures/generated/matrix/soap.xml";
// @ts-expect-error: as above
import OOXML_CJK from "../../test/fixtures/generated/matrix/ooxml-cjk.xml";
// @ts-expect-error: as above
import S3 from "../../test/fixtures/generated/matrix/s3-ascii.xml";
// @ts-expect-error: as above
import RSS_CRLF from "../../test/fixtures/generated/matrix/rss-crlf.xml";
// @ts-expect-error: as above
import ENTITIES from "../../test/fixtures/generated/matrix/entities.xml";
import { parse } from "../../src/index.ts";
import { WARMUP_ONE_BYTE, WARMUP_TWO_BYTE } from "../../src/warmup.ts";
import { serialize } from "../serialize/gen/acmf.ts"; // run spikes/serialize/variants.mjs first

declare const WARM: number;

const SOURCES: Record<string, string> = {
  "rss-ascii": RSS as string,
  svg: SVG as string,
  soap: SOAP as string,
  "ooxml-cjk": OOXML_CJK as string,
  "s3-ascii": S3 as string,
  "rss-crlf": RSS_CRLF as string,
  entities: ENTITIES as string,
};
const TREES = Object.fromEntries(Object.entries(SOURCES).map(([name, xml]) => [name, parse(xml)]));

let sink: unknown;
if (WARM) {
  const trees = [parse(WARMUP_ONE_BYTE), parse(WARMUP_TWO_BYTE)];
  for (let index = 0; index < 10; index++) sink = serialize(trees[index % 2]!);
}

let isolate: string | undefined;
let parses = 0;

export default {
  fetch(request: Request): Response {
    const url = new URL(request.url);
    isolate ??= crypto.randomUUID().slice(0, 8);
    if (url.pathname === "/health") return Response.json({ ok: true, isolate, parses, warm: WARM });
    if (url.pathname !== "/serialize") return Response.json({ isolate, error: "not found" }, { status: 404 });
    const tree = TREES[url.searchParams.get("fixture") ?? ""];
    if (tree === undefined) return Response.json({ isolate, error: "unknown fixture" }, { status: 400 });
    sink = serialize(tree);
    parses++; // serializations; named like final-worker.ts so final-run.mjs reads it
    return Response.json({ isolate, parses, warm: WARM, result: typeof sink });
  },
};
