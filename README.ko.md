# patty

[English](README.md) · 한국어

[ts-pattern](https://github.com/gvergnaud/ts-pattern) 의 `match(...)` 식을 빌드 때 일반 분기 코드로 바꿔, ts-pattern 과 같은 결과를 손으로 쓴 `switch` 수준의 속도로 내는 컴파일러입니다.
벤치마크에서 ts-pattern 대비 89~572배 빠르고, 어느 프런트엔드로 컴파일해도 V8·JavaScriptCore 모두 손으로 쓴 결정 트리와 ±8% 안입니다(자세히는 [docs/benchmarks.ko.md](docs/benchmarks.ko.md)).

```ts
// 입력
const reduce = (state: number, action: Action) =>
  match(action)
    .with({ type: 'inc', by: P.select() }, (by) => state + by)
    .with({ type: 'reset' }, () => 0)
    .otherwise(() => state);

// patty 출력(타입 표기는 뒤의 TS 변환이 지웁니다)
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

## 다른 프로젝트에 적용하기

아직 npm 에 올리지 않았으므로 이 저장소를 받아 두고 패키지를 링크해서 씁니다. [Node](https://github.com/nodejs/node) 22.18 이상이 필요합니다(패키지가 [TypeScript](https://github.com/microsoft/TypeScript) 소스 그대로라 Node 의 타입 제거로 읽음).

1. patty 를 받아 의존성을 설치합니다.

   ```sh
   git clone https://github.com/JUSTIVE/patty.git
   cd patty && pnpm install
   ```

2. 적용할 프로젝트에서 두 패키지를 링크합니다. `@patty/runtime` 은 빌드 결과가 import 하므로 일반 의존성입니다. ts-pattern 도 그대로 둡니다(`NonExhaustiveError`·`// patty-ignore`·런타임 조각이 씀).

   ```sh
   pnpm add -D @patty/unplugin@link:/path/to/patty/packages/unplugin
   pnpm add @patty/runtime@link:/path/to/patty/packages/runtime
   # npm: npm i -D /path/to/patty/packages/unplugin && npm i /path/to/patty/packages/runtime
   ```

3. 번들러 설정에 플러그인을 넣습니다. 플러그인은 스스로 TS 변환보다 먼저 돕니다(`enforce: 'pre'`).

   ```ts
   // vite.config.ts
   import patty from '@patty/unplugin/vite';
   export default { plugins: [patty()] };
   ```

   | 번들러 | import |
   |---|---|
   | [Vite](https://github.com/vitejs/vite) | `@patty/unplugin/vite` |
   | [Rollup](https://github.com/rollup/rollup)·[Rolldown](https://github.com/rolldown/rolldown) | `@patty/unplugin/rollup` |
   | [esbuild](https://github.com/evanw/esbuild) | `@patty/unplugin/esbuild` (`plugins: [patty()]`) |
   | [webpack](https://github.com/webpack/webpack) | `@patty/unplugin/webpack` |
   | [Rspack](https://github.com/web-infra-dev/rspack) | `@patty/unplugin/rspack` |

   옵션: `frontend: 'babel'`(기본 [oxc](https://github.com/oxc-project/oxc)), `tsconfig`(기본은 파일 위치에서 위로 찾음), `include(id)`(바꿀 파일), `quiet`(요약 끄기).

4. [Babel](https://github.com/babel/babel) 만 쓰는 프로젝트는 `@patty/babel` 을 링크해 TypeScript 프리셋보다 먼저 돌게 플러그인으로 넣습니다(Babel 은 플러그인을 프리셋보다 먼저 실행). 이름 문자열 `'@patty/babel'` 로 쓰면 Babel 이 `@patty/babel-plugin-babel` 로 바꿔 찾으므로 import 해서 넘깁니다.

   ```js
   // babel.config.js
   import patty from '@patty/babel';
   export default { plugins: [patty], presets: ['@babel/preset-typescript'] };
   ```

5. **SWC**(`@swc/core`, `.swcrc`): Wasm 플러그인을 빌드해 `jsc.experimental.plugins` 에 넣습니다. `@swc/core` 1.16.31 이 쓰는 `swc_core` 87.0.1 로 빌드하며, SWC Wasm 플러그인은 `swc_core` 가 호환되는 호스트에서만 돌아 다른 `@swc/core`·Next.js 버전에서는 읽지 못할 수 있습니다.

   ```sh
   rustup target add wasm32-wasip1
   pnpm build:swc   # patty 저장소에서 → packages/swc/target/wasm32-wasip1/release/patty_swc.wasm
   ```

   ```json
   { "jsc": { "experimental": { "plugins": [["/path/to/patty/packages/swc/target/wasm32-wasip1/release/patty_swc.wasm", {}]] } } }
   ```

   SWC 플러그인에는 TypeScript 타입 검사기가 없습니다. 같은 파일의 리터럴 `const`·`enum` 멤버는 알고, 나머지 동적 값은 실행 때 확인합니다(원시값이면 `Object.is`, 아니면 `@patty/runtime`). 빌드 끝 요약은 없고, SWC 는 모든 파일을 플러그인에 넘깁니다(파일당 약 0.5ms 더 듦).

6. 빌드하면 `patty: match N개 컴파일, …` 요약이 나옵니다. 빌드 에러(`PATTY001`~`006`)가 나면 메시지대로 고치거나 그 match 앞에 `// patty-ignore` 를 답니다. 동적 패턴이 있으면 타입 검사를 위해 `tsconfig.json` 이 필요합니다.

되돌리려면 설정에서 플러그인만 빼면 됩니다. 소스는 바꾸지 않습니다.

## 상태

M3 와 SWC 플러그인까지 됐습니다. ts-pattern 자체 테스트 스위트를 patty 로 컴파일해 446/446 통과합니다(oxc·Babel·SWC 세 프런트엔드). 아직 npm 에 올리지 않았습니다.

| 패키지 | 내용 |
|---|---|
| `@patty/core` | 파서를 모르는 코어: P 정규화, 코드 생성 |
| `@patty/types` | TypeScript 타입 검사기로 동적 패턴의 값 종류를 답함 |
| `@patty/oxc` | [oxc-parser](https://github.com/oxc-project/oxc) 프런트엔드(기본). 원본 텍스트에 편집을 이어 붙이고 소스맵을 냄 |
| `@patty/babel` | Babel 플러그인 |
| `packages/swc` | SWC Wasm 플러그인(코어의 Rust 이식) |
| `@patty/unplugin` | Vite·Rollup·Rolldown·esbuild·webpack·Rspack 연결 |
| `@patty/runtime` | 빌드 때 모양을 모르는 패턴 조각만 맞추는 런타임 도우미(ts-pattern matchPattern 이식, MIT) |
| `@patty/conformance` | ts-pattern 테스트 스위트를 patty 로 돌려 비교 |
| `@patty/testkit` | ts-pattern 과의 차등 종단 시험·퍼징(두 프런트엔드) |
| `bench` | 출력 전략별·컴파일러 출력 벤치마크, 빌드 속도 |

풀 수 없는 match 는 빌드 에러(`PATTY001`~`006`)입니다. 모양을 모르는 동적 패턴(사용자 matcher, 스프레드·계산된 문자열 키 같은 구문 등)은 그 조각만 `@patty/runtime` 으로 맞춥니다. 바로 앞에 `// patty-ignore` 를 단 match 는 ts-pattern 런타임 그대로 둡니다.

## 개발

```sh
pnpm install
pnpm build:swc   # SWC Wasm 플러그인 빌드(Rust wasm32-wasip1 대상 필요)
pnpm test        # SWC 플러그인을 빌드한 뒤 단위·차등 테스트(프런트엔드마다 퍼징 300회)
pnpm fuzz        # 퍼징 5000회
pnpm conformance # ts-pattern 테스트 스위트 비교(고정한 커밋을 받아 해시를 확인한 뒤 실행)
pnpm typecheck
pnpm bench                                # Node: 변형마다 별도 프로세스, 3회 중앙값(결과는 bench/results/)
pnpm --filter @patty/bench bench:bun      # Bun
pnpm --filter @patty/bench bench:all      # Node·Bun(약 25분)
pnpm --filter @patty/bench quirks         # 지켜야 할 ts-pattern 의미론 확인
node bench/scripts/build-speed.ts         # 프런트엔드별 빌드 속도
pnpm --filter @patty/bench docs           # 모두 재고 docs/benchmarks*.md 를 다시 씀
```
