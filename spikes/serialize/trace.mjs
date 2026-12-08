#!/usr/bin/env node
/**
 * S6d: does the serializer deoptimize and recompile when the document shape changes, as the
 * parser did (S5)? One fresh isolate in local workerd with the production JIT flags plus
 * --trace-opt --trace-deopt. Each fixture's tree is parsed untimed on /load, then serialized n
 * times with "@@ser <fixture> <n>" markers between V8's trace lines, so every compile and deopt
 * is tied to the call that triggered it. With WARM=1 the module serializes the parser's two
 * warm-up documents 10 times at module scope first (a candidate serializer warm-up); with
 * WARM=export it calls the serializer module's own warmupSerializer() instead (src/index.ts).
 *
 * Usage: SERIALIZER=spikes/serialize/gen/base.ts [WARM=1] node spikes/serialize/trace.mjs > trace.log
 *        SERIALIZER=src/index.ts WARM=export node spikes/serialize/trace.mjs > trace.log
 *        node spikes/serialize/trace.mjs --summary < trace.log
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PROD_FLAGS } from "../../scripts/v8-profiles.mjs";
import { bundleWorker, MATRIX_DIR, startWorkerd } from "../../scripts/workerd-run.mjs";

if (process.argv[2] === "--summary") {
  // Per marker: Turbofan/Maglev compiles (with their ms) and deopts of serializer functions.
  const lines = readFileSync(0, "utf8").split("\n");
  let marker = "(module scope)";
  const events = [];
  for (const line of lines) {
    const mark = /@@ser (\S+) (\d+)/.exec(line);
    if (mark) {
      marker = `${mark[1]} #${mark[2]}`;
      continue;
    }
    const done = /completed (?:compiling|optimizing) 0x[\da-f]+ <JSFunction (\w*)[^>]*> \(target (\w+)\)(?: - took ([\d.]+), ([\d.]+), ([\d.]+) ms)?/.exec(line);
    if (done) {
      const ms = done[3] ? (Number(done[3]) + Number(done[4]) + Number(done[5])).toFixed(2) : "?";
      events.push(`${marker}: ${done[2]} ${done[1]} ${ms} ms`);
      continue;
    }
    const deopt = /bailout \(kind: ([\w-]+), reason: ([^)]*)\): begin.*<JSFunction (\w*)/.exec(line);
    if (deopt) events.push(`${marker}: DEOPT ${deopt[3]} (${deopt[1]}: ${deopt[2]})`);
  }
  console.log(events.join("\n"));
  process.exit(0);
}

const serializer = resolve(process.env.SERIALIZER ?? "spikes/serialize/gen/base.ts");
const warm = process.env.WARM === "1";
const warmExport = process.env.WARM === "export";
const script = await bundleWorker(`
import * as serializerModule from ${JSON.stringify(serializer)};
const serialize = serializerModule.serialize;
import { parse } from ${JSON.stringify(resolve("src/index.ts"))};
import { WARMUP_ONE_BYTE, WARMUP_TWO_BYTE } from ${JSON.stringify(resolve("src/warmup.ts"))};
let tree = null;
let sink = null;
if (${warm}) {
  const trees = [parse(WARMUP_ONE_BYTE), parse(WARMUP_TWO_BYTE)];
  for (let index = 0; index < 10; index++) sink = serialize(trees[index % 2]);
}
if (${warmExport}) serializerModule.warmupSerializer();
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/load") { tree = parse(await request.text()); return new Response("ok"); }
    const n = Number(url.searchParams.get("n"));
    const label = url.searchParams.get("label");
    const first = Number(url.searchParams.get("i"));
    for (let index = 0; index < n; index++) {
      console.log("@@ser " + label + " " + (first + index));
      sink = serialize(tree);
    }
    return new Response(typeof sink);
  },
};`);

const plan = (process.env.PLAN ?? "rss-ascii:40,svg:20,soap:15,entities:15,ooxml-cjk:15,s3-ascii:15,rss-small:200")
  .split(",")
  .map((item) => item.split(":"));
const mf = await startWorkerd({ script, flags: `${PROD_FLAGS} --trace-opt --trace-deopt` });
const worker = await mf.getWorker("main");
for (const [name, n] of plan) {
  const loaded = await worker.fetch("http://trace/load", {
    method: "POST",
    body: readFileSync(`${MATRIX_DIR}/${name}.xml`, "utf8"),
  });
  await loaded.text();
  // One request per serialization, as traffic sends them.
  for (let index = 1; index <= Number(n); index++) {
    const response = await worker.fetch(`http://trace/run?n=1&label=${name}&i=${index}`);
    await response.text();
  }
}
await mf.dispose();
