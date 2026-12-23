# Benchmarks

English · [한국어](benchmarks.ko.md)

Compiled `match` expressions run **89–572× faster** than the ts-pattern runtime in these scenarios, and stay within **±8%** of a hand-written decision tree on both V8 and JavaScriptCore. The three frontends (oxc, Babel, SWC) produce equally fast code here.

## Setup

- Machine: Apple M4 Pro
- Runtimes: Node 24.15.0 (V8), Bun 1.4.0 (JavaScriptCore)
- ts-pattern 5.9.2, patty commit `734f2fb`, measured 2026-12-19
- Each variant is measured **in its own process**, three times; the table shows the median. Measuring variants one after another in one process favored whichever ran first (up to 2× on V8).
- One iteration calls the variant on 1024 pre-generated inputs ([mitata](https://github.com/evanwashere/mitata)); numbers are nanoseconds per call.
- Before timing, every variant except `hand` is checked to return exactly what ts-pattern returns on the same inputs.

## Scenarios

| Scenario | What it matches |
|---|---|
| `literal` | 8 string literals → number, `.exhaustive()` |
| `reducer` | Discriminated union with 7 actions, `P.select`, `P.select(key)`, `P.union`, `.otherwise()` |
| `fsm` | State machine on `match([state, event])` (a tuple input) with `P.not`, `P.when`, `P.select`, `P._` |
| `guards` | Object patterns with `P.number.gte`, `P.nullish`, `P.when`, `P.string.startsWith`, `P.array(P.string)`, `P.not` |

## Variants

| Variant | Output |
|---|---|
| `tsp` | The ts-pattern runtime (baseline) |
| `patty` | Compiled by patty with the oxc frontend (default) |
| `patty-babel` | Compiled by patty with the Babel frontend |
| `patty-swc` | Compiled by patty with the SWC Wasm plugin |
| `iife-call` | Hand-written: conditions inlined, wrapped in an IIFE, handlers kept as functions and called |
| `iife-inline` | Hand-written: like `iife-call` with handler bodies inlined |
| `ternary` | Hand-written: a chain of ternaries |
| `stmt` | Hand-written: an `if` chain in statement position |
| `tree` | Hand-written: decision tree (`switch` on the discriminant, shared checks) |
| `hand` | Idiomatic code a person would write. Drops checks ts-pattern makes (`in`, `typeof`), so it is an upper bound, not an equivalent |

## Runtime: nanoseconds per call (speedup over ts-pattern)

| | | `tsp` | `patty` | `patty-babel` | `patty-swc` | `iife-call` | `iife-inline` | `ternary` | `stmt` | `tree` | `hand` |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `literal` | Node 24.15.0 | 223 | **1.76 (126×)** | **1.82 (122×)** | **1.87 (119×)** | 3.70 (60×) | 3.47 (64×) | 1.84 (121×) | 1.88 (118×) | 1.89 (118×) | 4.91 (45×) |
|  | Bun 1.4.0 | 173 | **1.83 (94×)** | **1.79 (97×)** | **1.95 (89×)** | 5.54 (31×) | 3.73 (46×) | 1.73 (100×) | 1.76 (98×) | 1.92 (90×) | 1.84 (94×) |
| `reducer` | Node 24.15.0 | 1594 | **2.82 (564×)** | **2.79 (572×)** | **2.79 (572×)** | 4.74 (336×) | 4.85 (329×) | 3.08 (517×) | 3.05 (524×) | 2.73 (585×) | 2.69 (592×) |
|  | Bun 1.4.0 | 863 | **2.57 (336×)** | **2.52 (342×)** | **2.63 (328×)** | 10.33 (84×) | 8.95 (97×) | 4.10 (211×) | 4.10 (211×) | 2.52 (342×) | 2.37 (364×) |
| `fsm` | Node 24.15.0 | 1329 | **4.67 (285×)** | **4.41 (301×)** | **4.45 (299×)** | 8.28 (161×) | 7.04 (189×) | — | 6.22 (214×) | 4.45 (299×) | 4.15 (320×) |
|  | Bun 1.4.0 | 724 | **5.13 (141×)** | **5.06 (143×)** | **5.13 (141×)** | 14.94 (48×) | 10.90 (66×) | — | 6.94 (104×) | 5.22 (139×) | 4.55 (159×) |
| `guards` | Node 24.15.0 | 2422 | **6.81 (355×)** | **6.67 (363×)** | **6.73 (360×)** | 9.13 (265×) | 9.15 (265×) | — | 6.90 (351×) | 6.65 (364×) | 6.45 (376×) |
|  | Bun 1.4.0 | 1477 | **6.33 (233×)** | **6.55 (226×)** | **6.40 (231×)** | 11.22 (132×) | 9.36 (158×) | — | 6.37 (232×) | 6.26 (236×) | 5.73 (258×) |

## Build speed

Each frontend compiles the four scenario files 200 times; the table shows milliseconds per file. The scenarios need no type information, so the TypeScript checker never starts here.

| Build | ms per file |
|---|---|
| oxc (default) | 0.80 |
| Babel | 1.63 |
| Babel, parse and print only (no patty) | 0.97 |
| SWC with the Wasm plugin | 0.79 |
| SWC, strip types and print only (no plugin) | 0.21 |

SWC hands every file to the Wasm plugin, so its cost applies to files that do not use ts-pattern too.

The checker starts only when a file has a pattern whose shape depends on a value (for example `.with({ role }, …)` with a parameter `role`). Measured with the oxc frontend: the first such file costs about 380 ms (creating the language service), and each changed file after that about 30 ms.

## Runtime size

Code that ends up in your bundle, bundled with esbuild (minified, tree-shaken) and gzipped at level 9.

| | Minified | gzip |
|---|---|---|
| `@justive/patty-runtime`, everything (only files with runtime pattern fragments import it) | 1.2 KB | 0.63 KB |
| `@justive/patty-runtime`, `matchPattern` only | 1.0 KB | 0.56 KB |
| ts-pattern, `NonExhaustiveError` only (imported by `.exhaustive()`) | 4.0 KB | 1.46 KB |
| ts-pattern, everything | 7.8 KB | 2.62 KB |

The SWC Wasm plugin is 1.7 MB (a build-time dependency only).

## Caveats

- These are microbenchmarks on one machine. Real code mixes many call sites, which changes inlining and type feedback.
- The scenarios use literal and `P.*` patterns. Patterns whose shape is only known at run time go through `@justive/patty-runtime` and are as slow as ts-pattern for that fragment; the SWC plugin, which has no type checker, also checks unknown dynamic values at run time.
- `hand` is faster mostly because it skips checks that ts-pattern makes; patty keeps them so results match.

## Reproduce

```sh
pnpm install
pnpm build:swc
pnpm --filter @patty/bench docs   # ~25 min: compile with oxc·Babel·SWC, measure, rewrite this file
```
