# patty

English · [한국어](README.ko.md)

A compiler that turns [ts-pattern](https://github.com/gvergnaud/ts-pattern) `match(...)` expressions into plain branching code at build time, producing the same results as ts-pattern at the speed of a hand-written `switch`.
In benchmarks it is 89–572× faster than ts-pattern and within ±8% of a hand-written decision tree on both V8 and JavaScriptCore, with every frontend (see [docs/benchmarks.md](docs/benchmarks.md)).

```ts
// Input
const reduce = (state: number, action: Action) =>
  match(action)
    .with({ type: 'inc', by: P.select() }, (by) => state + by)
    .with({ type: 'reset' }, () => 0)
    .otherwise(() => state);

// patty output (type annotations are removed by the later TS transform)
const reduce = (state: number, action: Action) => {
  const _in = action;
  if (typeof _in === "object" && _in !== null) {
    if (_in.type === "inc" && "by" in _in) {
      let by = _in.by;
      return state + by;
    }
    if (_in.type === "reset") {
      return 0;
    }
  }
  {
    return state;
  }
};
```

## Using patty in another project

patty is not on npm yet, so check out this repository and link its packages. [Node](https://github.com/nodejs/node) 22.18 or later is required (the packages ship [TypeScript](https://github.com/microsoft/TypeScript) sources that Node loads with its built-in type stripping).

1. Clone patty and install its dependencies.

   ```sh
   git clone https://github.com/JUSTIVE/patty.git
   cd patty && pnpm install
   ```

2. In your project, link the two packages. `@patty/runtime` is a regular dependency because the build output imports it. Keep ts-pattern as well (`NonExhaustiveError`, `// patty-ignore` and runtime fragments use it).

   ```sh
   pnpm add -D @patty/unplugin@link:/path/to/patty/packages/unplugin
   pnpm add @patty/runtime@link:/path/to/patty/packages/runtime
   # npm: npm i -D /path/to/patty/packages/unplugin && npm i /path/to/patty/packages/runtime
   ```

3. Add the plugin to your bundler config. It runs before the TypeScript transform on its own (`enforce: 'pre'`).

   ```ts
   // vite.config.ts
   import patty from '@patty/unplugin/vite';
   export default { plugins: [patty()] };
   ```

   | Bundler | Import |
   |---|---|
   | [Vite](https://github.com/vitejs/vite) | `@patty/unplugin/vite` |
   | [Rollup](https://github.com/rollup/rollup), [Rolldown](https://github.com/rolldown/rolldown) | `@patty/unplugin/rollup` |
   | [esbuild](https://github.com/evanw/esbuild) | `@patty/unplugin/esbuild` (`plugins: [patty()]`) |
   | [webpack](https://github.com/webpack/webpack) | `@patty/unplugin/webpack` |
   | [Rspack](https://github.com/web-infra-dev/rspack) | `@patty/unplugin/rspack` |

   Options: `frontend: 'babel'` (default: [oxc](https://github.com/oxc-project/oxc)), `tsconfig` (default: searched upward from each file), `include(id)` (files to transform), `quiet` (no summary).

4. In a Babel-only project, link `@patty/babel` and add it as a plugin so it runs before the TypeScript preset ([Babel](https://github.com/babel/babel) runs plugins before presets). Import it and pass the function: as the string `'@patty/babel'`, Babel would look for `@patty/babel-plugin-babel`.

   ```js
   // babel.config.js
   import patty from '@patty/babel';
   export default { plugins: [patty], presets: ['@babel/preset-typescript'] };
   ```

5. **SWC** (`@swc/core`, `.swcrc`): build the Wasm plugin and add it to `jsc.experimental.plugins`. It is built with `swc_core` 87.0.1, the version `@swc/core` 1.16.31 uses; SWC Wasm plugins only run on a host with a compatible `swc_core`, so other `@swc/core` or Next.js versions may refuse to load it.

   ```sh
   rustup target add wasm32-wasip1
   pnpm build:swc   # in the patty checkout → packages/swc/target/wasm32-wasip1/release/patty_swc.wasm
   ```

   ```json
   { "jsc": { "experimental": { "plugins": [["/path/to/patty/packages/swc/target/wasm32-wasip1/release/patty_swc.wasm", {}]] } } }
   ```

   The SWC plugin has no TypeScript type checker. Literal `const`s and `enum` members in the same file are known; other dynamic values are checked at run time (primitive → `Object.is`, otherwise `@patty/runtime`). It prints no build summary, and SWC passes every file through the plugin (about +0.5 ms per file).

6. The build prints a `patty: match N개 컴파일, …` summary. On a build error (`PATTY001`–`006`), fix the code as the message suggests or put `// patty-ignore` before that match. Dynamic patterns need a `tsconfig.json` for type checking.

To undo, remove the plugin from your config. patty never changes your source files.

## Status

Milestones M1–M3 and the SWC plugin are done. patty compiles ts-pattern's own test suite and passes 446/446 tests with all three frontends (oxc, Babel, SWC). Not yet published to npm.

| Package | Purpose |
|---|---|
| `@patty/core` | Parser-agnostic core: normalizes `P` patterns and generates code |
| `@patty/types` | Uses the TypeScript type checker to tell what kind of value a dynamic pattern is |
| `@patty/oxc` | [oxc-parser](https://github.com/oxc-project/oxc) frontend (default). Edits the original text and emits source maps |
| `@patty/babel` | Babel plugin |
| `packages/swc` | SWC Wasm plugin (Rust port of the core) |
| `@patty/unplugin` | Integration for Vite, Rollup, Rolldown, esbuild, webpack and Rspack |
| `@patty/runtime` | Runtime helper that matches only the pattern fragments whose shape is unknown at build time (port of ts-pattern's `matchPattern`, MIT) |
| `@patty/conformance` | Runs ts-pattern's test suite through patty and compares the results |
| `@patty/testkit` | Differential end-to-end tests and fuzzing against ts-pattern (both frontends) |
| `bench` | Benchmarks of output strategies and compiler output, plus build speed |

A `match` that cannot be compiled is a build error (`PATTY001`–`006`). Dynamic patterns whose shape is unknown (custom matchers, spreads, computed string keys and similar) are matched by `@patty/runtime` for that fragment only. A `match` preceded by `// patty-ignore` is left to the ts-pattern runtime.

### Semantics

The output behaves exactly like ts-pattern, including corner cases such as `Object.is` for literals, selection leaking between `P.union` alternatives, key order, and evaluation order of `.with()` arguments. It relies on three documented assumptions (section 3-2 of the design doc): property reads are pure, an `in` check can be skipped when the sub-pattern rejects `undefined`, and pure predicates may be reordered. Code that matches on getters with side effects or on inconsistent Proxies is not supported.

## Development

```sh
pnpm install
pnpm build:swc   # build the SWC Wasm plugin (needs the wasm32-wasip1 Rust target)
pnpm test        # builds the SWC plugin, then unit and differential tests (300 fuzz runs per frontend)
pnpm fuzz        # 5000 fuzz runs
pnpm conformance # compare against ts-pattern's test suite (fetches a pinned commit and checks its hash before running)
pnpm typecheck
pnpm bench                                # Node: each variant in its own process, median of 3 (results in bench/results/)
pnpm --filter @patty/bench bench:bun      # Bun
pnpm --filter @patty/bench bench:all      # Node and Bun (about 25 minutes)
pnpm --filter @patty/bench quirks         # check the ts-pattern semantics patty must preserve
node bench/scripts/build-speed.ts         # build speed per frontend
pnpm --filter @patty/bench docs           # measure everything and rewrite docs/benchmarks*.md
```
