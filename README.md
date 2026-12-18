# patty

ts-pattern 의 `match(...)` 식을 빌드 때 일반 분기 코드로 바꿔, ts-pattern 과 같은 결과를 손으로 쓴 `switch` 수준의 속도로 내는 컴파일러입니다.
벤치마크에서 ts-pattern 대비 57~312배 빠르고, 손으로 쓴 결정 트리와 ±10% 안입니다(자세히는 [docs/design.md](docs/design.md) 1절).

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

## 상태

M1(코어 + Babel 플러그인 + 타입 제공자 + 차등 퍼징)까지 됐습니다. 아직 npm 에 올리지 않았습니다.

| 패키지 | 내용 |
|---|---|
| `@patty/core` | 파서를 모르는 코어: P 정규화, 코드 생성 |
| `@patty/types` | TypeScript 타입 검사기로 동적 패턴의 값 종류를 답함 |
| `@patty/babel` | Babel 플러그인(TS 타입 제거보다 먼저 실행) |
| `@patty/testkit` | ts-pattern 과의 차등 퍼징 |
| `bench` | 출력 전략별·컴파일러 출력 벤치마크 |

풀 수 없는 match 는 빌드 에러(`PATTY001`~`006`)입니다. 바로 앞에 `// patty-ignore` 를 단 match 는 ts-pattern 런타임 그대로 둡니다.

## 개발

```sh
pnpm install
pnpm test        # 단위·차등 테스트(퍼징 300회)
pnpm fuzz        # 퍼징 5000회
pnpm typecheck
pnpm bench                                # Node (결과는 bench/results/)
pnpm --filter @patty/bench bench:bun      # Bun
pnpm --filter @patty/bench quirks         # 지켜야 할 ts-pattern 의미론 확인
```
