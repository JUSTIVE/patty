# patty

ts-pattern 의 `match(...)` 식을 빌드 때 일반 분기 코드로 바꿔, ts-pattern 과 같은 결과를 손으로 쓴 `switch` 수준의 속도로 내는 컴파일러입니다.

지금은 벤치마크·설계 단계입니다. 설계는 [docs/design.md](docs/design.md) 에 있습니다.

```sh
pnpm install
pnpm bench                                # Node: 출력 전략별 속도 비교 (결과는 bench/results/)
pnpm --filter @patty/bench bench:bun      # Bun(JavaScriptCore)
pnpm --filter @patty/bench verify         # 모든 변형이 ts-pattern 과 같은 결과인지
pnpm --filter @patty/bench quirks         # 지켜야 할 ts-pattern 의미론 확인
pnpm typecheck
```
