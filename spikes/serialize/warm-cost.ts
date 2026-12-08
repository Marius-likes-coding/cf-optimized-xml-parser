/**
 * S6d: CPU of a serializer warm-up in a fresh isolate (bench:cold's "#1" column is what an
 * isolate pays once). prepare() parses the parser's two warm-up documents untimed; warm()
 * serializes them 10 times, as WARM=1 in spikes/serialize/trace.mjs does.
 */
import { parse, type XmlDocument } from "../../src/index.js";
import { WARMUP_ONE_BYTE, WARMUP_TWO_BYTE } from "../../src/warmup.js";
import { serialize } from "./gen/acmf.js";

export function prepare(): XmlDocument[] {
  return [parse(WARMUP_ONE_BYTE), parse(WARMUP_TWO_BYTE)];
}

export function warm(trees: XmlDocument[]): string {
  let out = "";
  for (let index = 0; index < 10; index++) out = serialize(trees[index % 2] as XmlDocument);
  return out;
}
