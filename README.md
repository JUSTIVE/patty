# patty

ts-pattern 의 `match(...)` 식을 빌드 때 일반 분기 코드로 바꿔, ts-pattern 과 같은 결과를 손으로 쓴 `switch` 수준의 속도로 내는 컴파일러입니다.
벤치마크에서 ts-pattern 대비 58~338배 빠르고, 손으로 쓴 결정 트리와 ±6% 안입니다(자세히는 [docs/design.md](docs/design.md) 1절).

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

## 쓰기

```ts
// vite.config.ts
import patty from '@patty/unplugin/vite';
export default { plugins: [patty()] }; // frontend: 'babel' 로 Babel 을 고를 수 있음
```

Rollup·esbuild·webpack·Rspack 은 `@patty/unplugin/{rollup,esbuild,webpack,rspack}` 입니다. Babel 파이프라인에는 `@patty/babel` 을 TS 타입 제거보다 먼저 넣습니다.
빌드가 끝나면 `patty: match N개 컴파일, M개 건너뜀(patty-ignore)` 과 건너뛴 위치를 출력합니다.

## 상태

M3 까지 됐습니다. ts-pattern 자체 테스트 스위트를 patty 로 컴파일해 446/446 통과합니다(두 프런트엔드). 아직 npm 에 올리지 않았습니다.

| 패키지 | 내용 |
|---|---|
| `@patty/core` | 파서를 모르는 코어: P 정규화, 코드 생성 |
| `@patty/types` | TypeScript 타입 검사기로 동적 패턴의 값 종류를 답함 |
| `@patty/oxc` | oxc-parser 프런트엔드(기본). 원본 텍스트에 편집을 이어 붙이고 소스맵을 냄 |
| `@patty/babel` | Babel 플러그인 |
| `@patty/unplugin` | Vite·Rollup·Rolldown·esbuild·webpack·Rspack 연결 |
| `@patty/runtime` | 빌드 때 모양을 모르는 패턴 조각만 맞추는 런타임 도우미(ts-pattern matchPattern 이식, MIT) |
| `@patty/conformance` | ts-pattern 테스트 스위트를 patty 로 돌려 비교 |
| `@patty/testkit` | ts-pattern 과의 차등 종단 시험·퍼징(두 프런트엔드) |
| `bench` | 출력 전략별·컴파일러 출력 벤치마크, 빌드 속도 |

풀 수 없는 match 는 빌드 에러(`PATTY001`~`006`)입니다. 모양을 모르는 동적 패턴(사용자 matcher 등)은 그 조각만 `@patty/runtime` 으로 맞춥니다. 바로 앞에 `// patty-ignore` 를 단 match 는 ts-pattern 런타임 그대로 둡니다.

## 개발

```sh
pnpm install
pnpm test        # 단위·차등 테스트(퍼징 300회)
pnpm fuzz        # 퍼징 5000회
pnpm conformance # ts-pattern 테스트 스위트 비교(저장소를 받음)
pnpm typecheck
pnpm bench                                # Node (결과는 bench/results/)
pnpm --filter @patty/bench bench:bun      # Bun
pnpm --filter @patty/bench quirks         # 지켜야 할 ts-pattern 의미론 확인
node bench/scripts/build-speed.ts         # 프런트엔드별 빌드 속도
```
