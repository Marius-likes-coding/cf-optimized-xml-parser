# S6: serializer design

Settles the open implementation choices of the serializer plan (`serialize()`, approved 2026-12-08): how to check whether a string needs escaping (S6a), how to build the output (S6b), how to check names (S6c), and whether the serializer needs a warm-up (S6d). Run 2026-12-08 on local workerd 1.20260815.1 with the production JIT flags, pinned with `taskset -c 4,5`; load average ~1. Deciding metric, as for the parser: total CPU over the first 100 calls in a fresh isolate (`bench:cold`), then warm, then memory.

## Setup

- `spikes/serialize/base.ts` is a complete serializer with the planned rules and checks (compact output, `declaration`, `maxDepth`, TypeError on trees that can't be written as well-formed XML). `spikes/serialize/variants.mjs` writes each variant to `spikes/serialize/gen/` as a full copy with one `//#region` swapped. Variants share no function: in one bench Worker, a shared function would share its V8 feedback.
- `spikes/serialize/roundtrip.mjs` is the correctness gate. For 33 documents (every matrix and generated fixture, both warm-up documents, edge cases), every variant's output must parse back to the same tree, byte-identical across variants. For 24 hostile hand-built trees, all variants must throw the same error type or write the same string, and that string must parse. All variants pass.
- The bench harness gained `prepare` (`scripts/bench-lib.mjs`): the tree is parsed once per isolate, variant and fixture, on an untimed request, so the numbers are serialization only. Competitors serialize their own parse output (`bench/compare/serializers.ts`).
- Command: `SAMPLES=20 taskset -c 4,5 node scripts/bench-cold.mjs spikes/serialize/gen/<v>.ts#serialize,… <fixtures>`.

## Round 1: one choice at a time

Total ms over 100 calls (20 isolates, 20% trimmed mean). The baseline (`base`) checks text with 4 `indexOf` calls, attribute values with 6, escapes with a charCode loop, caches names in a 256-slot direct-mapped table, and builds the output with `+=`.

| variant | rss-ascii | svg | soap | s3-ascii | ooxml-ascii | sitemap | entities | rss-small |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| base | 66.4 | 125.4 | 69.7 | 38.2 | 74.7 | 63.6 | 69.2 | 6.09 |
| a-regex: fast check with one regex `test()` | 62.8 | **94.0** | **60.1** | **33.6** | **67.2** | 60.6 | 69.0 | 5.94 |
| a-loop: fast check with a charCode loop | 72.9 | 104.7 | 69.7 | 50.3 | 72.9 | 66.1 | 68.1 | 8.34 |
| a-replace: slow path `replace(re, fn)` | **52.6** | 124.5 | 71.9 | 38.2 | 75.1 | 65.5 | 72.8 | **5.29** |
| b-join: output as array + `join("")` | 76.9 | 157.7 | 89.6 | 54.1 | 95.6 | 81.2 | 82.5 | 7.67 |
| c-plain: `NAME_RE.test` per name | 67.7 | 130.7 | 75.3 | 40.2 | 75.4 | 69.3 | 69.2 | 5.67 |
| c-set: per-call `Set` of checked names | 64.2 | 113.5 | 67.8 | 34.3 | **63.9** | 61.4 | 65.2 | 6.19 |
| c-ascii: ASCII charCode loop, regex fallback | 66.8 | 122.3 | 73.8 | 39.0 | 70.6 | 65.4 | 68.9 | 5.91 |

- **S6a fast check: regex.** One `test()` beats 4–6 `indexOf` calls, most on attribute-heavy documents (svg −25%). A charCode loop is slower in the early tiers, as the parser's S1 found for scanning.
- **S6a slow path: charCode loops are slow in the first call.** The first call runs in Ignition, where a per-character loop over long text is expensive: `replace()` cuts rss-ascii's first call from 3.4 to 1.6 ms. But it costs on entity-dense text (round 2).
- **S6b: `+=` wins.** `join` is 15–40% slower. Counting the consumer's flatten too (serialize + `TextEncoder.encode`, as `serializeToBytes` and a `Response` body do), `+=` still wins on every fixture: svg 122 vs 154 ms, soap 73 vs 88, entities 100 vs 106, rss-small 7.7 vs 8.6.
- **S6c: a per-call `Set`.** It beats the direct-mapped cache (−3…−15%, except rss-small +1.6%), and a plain regex test is 2–8% worse than either cache. The ASCII loop gains nothing.

## Round 2: combinations

`ac` = regex fast checks + `Set`. Then three slow paths on top: `acr` = `replace(re, fn)`, `acc` = chained `replaceAll` with string patterns, `acm` = memoized `indexOf` jumps (round 3).

| variant | rss-ascii | svg | soap | s3-ascii | ooxml-ascii | sitemap | entities | rss-small |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| base | 68.4 | 120.3 | 70.0 | 37.5 | 72.4 | 64.6 | 70.4 | 7.17 |
| ac | 59.3 | 77.8 | 53.2 | 31.1 | 50.8 | 59.3 | **62.3** | 6.05 |
| acr | 47.2 | 78.4 | 52.9 | 31.1 | 51.3 | 61.6 | 68.0 | 5.22 |
| acc | **45.9** | 78.8 | 52.4 | 31.6 | 50.7 | 58.2 | 69.4 | **4.68** |

`ac` beats `base` everywhere: −8% (sitemap) to −35% (svg). The native slow paths gain another 22% on rss-ascii and rss-small, but lose 9–11% on entity-dense text: there, `replaceAll` makes 4–6 passes and allocates intermediate strings, while the optimized charCode loop handles dense references cheaply.

## Round 3: a slow path that is native and cheap on dense references

`acm` replaces the charCode loop with memoized `indexOf` jumps, the parser's own technique: one search per kind of special character up front, then one search per escaped character, with the nearest position taken each step. It costs a few bytecodes per escaped character instead of per character, and one pass instead of 4–6. The machine was busier than in round 2 (higher absolute numbers), but the variants run interleaved:

| variant | rss-ascii | sitemap | entities | rss-small | svg | soap |
|---|---:|---:|---:|---:|---:|---:|
| ac | 66.1 | 71.8 | 87.3 | 11.4 | 79.4 | 53.0 |
| acc | 50.5 | 65.3 | 107.5 | **9.0** | 79.6 | 52.8 |
| acm | **48.4** | **60.5** | **80.3** | 9.5 | **78.3** | 53.7 |

`acm` is the only slow path that wins on entity-dense text too (−8% vs `ac`, −25% vs `acc`) while keeping most of the gain on ordinary text (rss-ascii −27%, sitemap −16%, rss-small −17% vs `ac`).

## Memory: the `+=` rope keeps 2–4× its length alive

`bench:memory` (retained heap of the result, KB):

| result | rss-ascii | svg | soap | entities | rss-small |
|---|---:|---:|---:|---:|---:|
| input string | 114 | 197 | 106 | 123 | 3.6 |
| `acm`: `+=` rope | 231 | 507 | 401 | 284 | 7.2 |
| `b-join`: flat string | 104 | 126 | 105 | 227 | 3.2 |
| `acmf`: `acm`, flattened before returning | 104 | 126 | 105 | 227 | 3.2 |
| for scale: our parse tree | 76 | 219 | 192 | 275 | 2.7 |

A rope holds one ConsString per piece until something flattens it, so it can be larger than the parse tree. `acmf` flattens it before returning: `charCodeAt` on a cons string flattens it in place. `bench:memory` shows this in Ignition, and the steady-state cost below (+0.1 ms per call on svg) shows the copy in optimized code too. It costs one copy. The consumer would make that copy anyway: `TextEncoder`, and a `Response` body when workerd writes the string out. CPU, total ms:

| variant | rss-ascii | svg | soap | entities | rss-small |
|---|---:|---:|---:|---:|---:|
| acm, serialize only | 45.9 | 83.3 | 54.1 | 56.1 | 11.3 |
| acmf, serialize only | 48.1 | 86.9 | 56.8 | 62.2 | 10.7 |
| acm + `TextEncoder.encode` | 49.7 | 86.8 | 56.8 | 96.1 | 12.4 |
| acmf + `TextEncoder.encode` | 53.1 | 85.6 | 57.0 | 93.6 | 12.5 |

On its own, flattening costs 4–11%. With the consumer counted it is neutral (−3% to +7%, about +1% on average, within run noise), because the copy moves instead of being added. The retained result drops 2–4×. Memory is a first-class target (the goals' order: cold CPU, then warm CPU, then retained memory), so **`acmf` is the design**. The choice is reversible: dropping the flatten is one line.

## S6d: shape changes deoptimize the serializer too

`spikes/serialize/trace.mjs`: one fresh isolate, production flags plus `--trace-opt --trace-deopt`, one serialization per request: rss-ascii ×40 → svg ×20 → soap ×15 → entities ×15 → ooxml-cjk ×15 → s3-ascii ×15 → rss-small ×200 (`acmf`).

- **No warm-up:**
  - `write` reaches Maglev at #17 (1.4 ms) and Turbofan at #37 (6.5 ms).
  - svg #1 deoptimizes it ("Insufficient type feedback for compare operation": paths RSS never ran, such as the duplicate-attribute loop). It recompiles in Maglev (1.5 ms), then in Turbofan at svg #20 (6.6 ms).
  - ooxml-cjk #1 deoptimizes `write` and `escapeText` ("…for call": two-byte text, the whitespace-text path). This brings another Maglev (1.4 ms) and Turbofan (5.8 ms) compile.
  - In total, `write` is top-tier compiled three times, about 15 ms of extra compile per isolate locally.
- **Warm-up at module scope:** 10 serializations of the parser's two warm-up documents. Then there are no deopts: `write` compiles once in Maglev (#2) and once in Turbofan (#22). The only other top-tier compile is `attributes` on svg #1, which is a first tier-up, not a deopt.
- **Warm-up cost:** 1.0–1.3 ms of CPU, once per isolate (`spikes/serialize/warm-cost.ts`, cold, 20 isolates). At module scope it runs under the startup budget.

Locally, S5's criterion is met: the warm-up (~1 ms once) prevents recompiles (~15 ms per isolate that sees a shape change).

### Remote check on Cloudflare

`spikes/remote/serialize-worker.ts` was deployed under the bench Worker's name (user-approved, 2026-12-08 ~22:35 UTC), once with `--define WARM:0` and once with `WARM:1`, with a fresh deploy per run; the real bench Worker was redeployed afterwards. Trees are parsed at module scope, so each request's CPU (`wrangler tail`, whole ms) is one serialization. Sequence: rss-ascii ×40 (R), svg ×25 (S), soap ×15 (P), ooxml-cjk ×15 (O), s3-ascii ×15 (B), rss-crlf ×15 (C), entities ×15 (E), sent through `spikes/remote/final-run.mjs` with `ENDPOINT=/serialize`. Each run got 140 of its 155 tail events, all from one isolate.

| | total CPU | rss-ascii | svg | soap | ooxml-cjk | s3 | rss-crlf | entities | requests ≥ 4 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| no warm-up | 149 ms | 44 | 47 | 12 | 22 | 8 | 5 | 11 | R16:4 R37:15 S42:5 S60:12 O86:4 |
| warm-up | **95 ms** | 34 | 30 | 11 | 11 | 1 | 1 | 7 | R22:9 S41:4 |

- **The spikes sit where the local trace put them:**
  - the top-tier compile of `write` (R37 cold, R22 warmed);
  - svg's deopt, then a Maglev recompile (S42) and a Turbofan recompile (S60);
  - ooxml-cjk's recompile (O86).
- **Remote compiles are not cheaper than local ones here.** A Turbofan compile of `write` takes 9–15 ms against 6.5 ms locally.
- **The warm-up works on Cloudflare too.** It removes the shape-change recompiles, and request CPU over the run falls by 36% (149 → 95 ms). Worker startup time rose from 24 to 26 ms, which matches the ~1–2 ms warm-up.

**Decision: ship `warmupSerializer()`.** It is a separate export, so parse-only bundles stay unchanged (D14). The runs above warmed up with the parser's warm-up documents; the shipped warm-up uses its own small tree that covers every serializer path, including those the parser's documents can't produce: whitespace-only text and CR from character references, attribute values with tab/LF/CR/quote, more than 16 attributes, PIs with and without data, and two-byte text. Block coverage of the warm-up should leave only error paths unrun, as for the parser.

## Results for the implementation

- Fast checks: one regex `test()` per text (`/[&<>\r]/`) and per attribute value (`/[&<"\t\n\r]/`).
- Slow paths: memoized `indexOf` jumps, outlined.
- Names: `NAME_RE` behind a per-call `Set`, emptied at the end of every call so it never keeps an input alive.
- Output: `+=` into one string, flattened before returning.
- Warm-up: `warmupSerializer()`, 16 serializations of two small kitchen-sink trees, confirmed on Cloudflare.
- Serializer vs competitors (round 0, 4 isolates, steering only): svg 183 ms (baseline) vs txml 386 and fast-xml-parser 741. Final numbers come with PR D.

## Checks on the shipped code (PR B)

`src/serialize.ts` is `acmf` plus an `Array.isArray(attrs)` check. Its flatten stores `out.charCodeAt(0)` in a module-level variable, so the compiler can't drop the read as unused.

- **Parity with the spike.** `bench:cold`, 20 isolates × 100, pinned to two cores; 100-call totals in ms:

  | fixture | rss-ascii | svg | soap | ooxml-cjk | entities | s3-ascii |
  |---|---:|---:|---:|---:|---:|---:|
  | `src/bench-serialize.ts#compact` | 46.25 | 83.60 | 61.36 | 70.34 | 60.37 | 47.88 |
  | `acmf` | 45.50 | 83.64 | 62.30 | 68.65 | 59.15 | 48.86 |

  All within ±2.5%, with mixed signs.
- **The flatten survives optimization.** In Node, after 3,000 calls, 50 kept svg results retain 126 KB each, the flat size of the 128,555-character output. Without the store they retain 763 KB each.
- **Warm-up coverage.** V8 block coverage after `warmupSerializer()` alone leaves only error paths unrun. The first version of the tree missed two non-error blocks, now covered:
  - the `"xml"` comparison for three-letter PI targets, a call without feedback that would deopt `markup` on the first `<?php …?>`;
  - escaped text without `&`.

  `test/unit/serialize.test.ts` asserts the warm-up trees' shape, so later edits can't silently drop coverage.
- **Trace (`SERIALIZER=src/index.ts WARM=export`).**
  - Without the warm-up, `serializeTree` deopts at svg #1 and ooxml-cjk #1 (and `escapeText` at ooxml-cjk #1), then pays two extra Turbofan compiles (6.6 and 9.1 ms), as in the spike.
  - With `warmupSerializer()`, there are no serializer deopts, and `serializeTree` compiles in Turbofan once.
  - With `warmup()` and then `warmupSerializer()`, the serializer is equally clean, and the parser's events match those of `warmup()` alone.
  - `warmupSerializer()` alone parses its two trees, which brings the parser's first Maglev compile forward. A Worker that also parses several shapes should call `warmup()` too, as the README says.
- **Warm-up cost.** 2.3 ms in a fresh isolate (`bench:cold` #1, 20 isolates), the two parses included. The spike's 1.0–1.3 ms excluded the parses.
- **Pre-existing, for the optimization loop.** The parser's own `warmup()` gets `parseString` Maglev-compiled at module scope and then deoptimizes it there (`wrong map`). This runs under the startup budget, not a request's CPU.

## `indent` and `serializeToBytes()` (PR C)

- **Shape.** Indented output has its own walk, `serializeIndented`, a copy of the compact walk with line breaks added. `serialize()` picks one of the two. The compact walk is unchanged.
- **Warm-up.** Indented output needs its own warm-up: `warmupSerializer({ indent })`.
  - **Coverage:** after `warmupSerializer({ indent: "  " })`, block coverage leaves only error paths unrun in `serializeIndented`, `hasText` and `pad`.
  - **Trace without it:** `serializeIndented` deopts at svg #1 and ooxml-cjk #1, then gets two extra Turbofan compiles (7.5 and 8.5 ms), the same pattern as compact.
  - **Trace with it:** no serializer deopts, and one Turbofan compile.
- **Compact parity with main:** `bench:cold` total-100, 20 isolates, on a quiet machine:

  | fixture | rss-ascii | svg | soap | ooxml-cjk | entities | s3-ascii |
  |---|---:|---:|---:|---:|---:|---:|
  | main | 49.80 | 89.89 | 64.35 | 72.43 | 54.00 | 43.68 |
  | PR C | 49.96 | 91.45 | 63.47 | 72.46 | 53.97 | 42.86 |
  | change | +0.3% | +1.7% | −1.4% | 0.0% | −0.1% | −1.9% |

  Within noise, with mixed signs. A first run with other jobs on the machine read up to +7% (svg), with main itself about 15% slower than usual.
- **Indented and bytes, relative to compact.** `bench:cold` total-100, 20 isolates, in the same run as compact. That run was noisy (other jobs on the machine), so these figures are for steering only; PR D gates them.

  | fixture | rss-ascii | svg | soap | ooxml-cjk | entities | s3-ascii |
  |---|---:|---:|---:|---:|---:|---:|
  | indented | +8% | +2% | +11% | +23% | +13% | +9% |
  | bytes | +3% | −2% | −2% | +38% | +46% | −2% |

  - **Indented:** the added cost tracks how much element-only content a document has. ooxml-cjk is almost all of it.
  - **Bytes, one-byte output:** `TextEncoder.encode` costs next to nothing.
  - **Bytes, two-byte output:** ooxml-cjk, and entities, whose character references decode to characters above U+00FF. Transcoding UTF-16 to UTF-8 adds 38–46%. This happens in native code. A byte writer in JavaScript would run in Ignition for the first calls, and is unlikely to beat it, so none was tried.

## Against other serializers, and the CI gate (PR D)

`bench:cold` total-100, 20 isolates, one call per request (2026-12-09). Each library serializes its own parser's tree, prepared untimed:

| fixture | this serializer | txml | fast-xml-parser |
|---|---:|---:|---:|
| rss-ascii | **47** | 69 | 145 |
| svg | **89** | 269 | 556 |
| soap | **61** | 148 | 319 |
| s3-ascii | **48** | 93 | 197 |
| ooxml-ascii | **64** | 133 | 307 |
| sitemap | **61** | 108 | 245 |
| rss-small | 7.9 | **5.8** | 14.6 |

- **~100 KB documents:** 1.5–3× faster than txml, which checks nothing, and 3–6× faster than fast-xml-parser.
- **rss-small (3.5 KB):** txml is faster, about 50 µs per call after tier-up against 80 µs. At that size, fixed per-call work outweighs the writing: option handling, a `NAME_RE` test per distinct name per call (the name Set is emptied every call), and emptying the module state. This is a candidate for the optimization loop.

`perf-local` now gates the serializer like the parser (bench/README.md, "Targets"):
- compact on all 10 fixtures, cold and warm;
- indented and bytes, cold on rss-ascii, svg and soap;
- the retained output as information, which catches a lost flatten.

`perf-remote` reports compact on rss-ascii, svg and soap.

**The first CI A/A leaned.** PR #83's own perf run compared identical code. Parse rows and the
serializer's cold rows were ⚪. The serializer's warm rows leaned ±5%, the same way on every
runner:
- ooxml-ascii +5.1% and sitemap +5.7%, read as 🔴;
- svg −3.0%, soap −3.7% and s3-ascii −5.4%, read as 🟢.

Every warm isolate built the base tree first and the candidate tree second. Every runner also
ran the same schedule, with burst sizes from each variant's own calibration.

Now both variants serialize one tree, when their `prepare()` results are equal as JSON. Each
shard draws its own schedule, and both variants run bursts of the same size. Local A/A over 8
shards: all ⚪. bench/README.md, "Serializer targets", has the details.

**Calibration.** 6 CI A/A runs of the fixed harness: PR #83's run and 5 manual runs. All 276
gated rows were ⚪, and no interval excluded 0. Median 99% half-widths:
- cold: ±0.70% for parse, ±0.74–0.80% for the serializer;
- warm: ±1.95% for parse, ±1.57% for the serializer.

The remote serializer rows spread ±18%, report-only. One manual run's remote check stopped with
exit 2 (too few usable rounds on one Worker), a flake main's nightly also shows.
