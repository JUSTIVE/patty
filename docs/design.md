# patty 설계

[ts-pattern](https://github.com/gvergnaud/ts-pattern) 으로 쓴 `match(...)` 식을 빌드 때 일반 JS 분기 코드로 바꾸는 컴파일러입니다.
목표는 두 가지입니다. 결과는 ts-pattern 과 같아야 하고, 호출 비용은 손으로 쓴 `switch` 에 가까워야 합니다.

- 대상: ts-pattern 5.9.2 (`match`, `P`, `isMatching`, `NonExhaustiveError`)
- 상태: M3 까지 구현(코어, [Babel](https://github.com/babel/babel)·[oxc](https://github.com/oxc-project/oxc) 프런트엔드, 번들러 연결, 런타임 도우미). 남은 것은 6절 M4.
- 결정 기록: 7절(Q1~Q9).

---

## 1. 측정 결과

`bench/` 에서 ts-pattern 호출 하나를, 컴파일러가 낼 수 있는 출력 7가지로 손으로 바꿔 쓰고 속도를 비교했습니다.
변형마다 같은 입력 1024개에서 ts-pattern 과 결과가 같은지 먼저 검사합니다(`hand` 는 의미가 달라 일부 제외).

변형:

| 이름 | 출력 모양 |
|---|---|
| `tsp` | ts-pattern 런타임 그대로(기준) |
| `patty` | `tsp` 를 patty 로 컴파일한 출력. `bench/src/scenarios/*.patty.ts` 로 생성됩니다 |
| `iife-call` | 식 자리를 IIFE 로 감싸고, 핸들러 화살표 함수와 선택 객체·튜플을 그대로 만들어 호출 |
| `iife-inline` | IIFE 는 두되 핸들러 본문을 인라인 |
| `ternary` | 삼항 사슬로 식 자리에 그대로 |
| `stmt` | `return`/`const` 자리로 내려 `if` 사슬 |
| `tree` | `stmt` + 결정 트리(판별 값 한 번 읽고 `switch`, 공통 검사 묶기) |
| `hand` | 사람이 쓰는 관용 코드. `in` 검사 등을 버려 의미가 다를 수 있는 상한선 |

호출당 평균 시간(ns, Apple M4 Pro, 괄호는 ts-pattern 대비 배율). `patty` 는 `tsp` 소스를 실제 컴파일러(M2, oxc 프런트엔드)로 바꾼 결과입니다:

| 시나리오 | 런타임 | tsp | patty | iife-call | iife-inline | ternary | stmt | tree | hand |
|---|---|---|---|---|---|---|---|---|---|
| literal: 문자열 8개 → 숫자 | [Node](https://github.com/nodejs/node) 24.15 | 228 | **2.52 (90×)** | 8.96 (25×) | 5.21 (44×) | 2.41 (94×) | 2.51 (91×) | 2.43 (93×) | 6.81 |
|  | [Bun](https://github.com/oven-sh/bun) 1.4 | 173 | **2.98 (58×)** | 8.28 (21×) | 7.38 (23×) | 4.38 (40×) | 4.70 (37×) | 3.84 (45×) | 3.54 |
| reducer: 판별 유니온 7종 + select | Node 24.15 | 1535 | **4.55 (338×)** | 4.80 (320×) | 7.47 (205×) | 4.51 (340×) | 4.60 (334×) | 4.43 (347×) | 3.59 |
|  | Bun 1.4 | 791 | **4.22 (187×)** | 12.24 (65×) | 11.06 (71×) | 5.67 (139×) | 5.87 (135×) | 4.94 (160×) | 3.94 |
| fsm: `match([state, event])` | Node 24.15 | 1317 | **8.78 (150×)** | 8.56 (154×) | 7.68 (172×) | — | 11.92 (110×) | 8.31 (159×) | 6.38 |
|  | Bun 1.4 | 697 | **6.49 (108×)** | 16.43 (42×) | 13.31 (52×) | — | 8.21 (85×) | 6.33 (110×) | 5.74 |
| guards: P.number.gte·P.nullish·P.when·P.array 등 | Node 24.15 | 2421 | **9.49 (255×)** | 9.47 (256×) | 10.73 (226×) | — | 10.62 (228×) | 10.43 (232×) | 10.54 |
|  | Bun 1.4 | 1436 | **7.49 (192×)** | 13.25 (108×) | 11.55 (124×) | — | 7.41 (194×) | 7.20 (199×) | 8.33 |

Node 의 reducer·fsm 은 두 번 더 돌려 ±5% 안에서 같은 순서가 나오는 것을 확인했습니다.
원자료: `bench/results/{node,bun}.json`, `bench/results/{node,bun}.txt`. 다시 재려면 `pnpm bench`, `pnpm --filter @patty/bench bench:bun`.

### 읽은 것

1. **ts-pattern 호출 자체가 비용의 거의 전부입니다.** 어떤 출력을 골라도 25~350배 빨라집니다. 매 `.with` 마다 `MatchExpression` 객체, 선택용 클로저, 패턴 객체를 새로 만들기 때문입니다.
2. **IIFE 는 V8 에서는 거의 공짜지만 JavaScriptCore(Bun, Safari)에서는 1.5~2.5배 손해입니다.** 그래서 문장 자리로 내리는 `stmt` 를 기본으로 삼고, IIFE 는 마지막 수단으로 둡니다.
3. **핸들러 인라인 효과는 엔진·모양마다 들쭉날쭉합니다.** V8 reducer 에서는 오히려 `iife-inline` 이 `iife-call` 보다 느렸습니다. 인라인 자체보다 "IIFE 를 없애는 것" 이 더 안정적인 이득입니다.
4. **결정 트리는 갈래가 많고 공통 접두가 있을 때만 이깁니다.** fsm(튜플 2단 판별)에서 Bun 25%, Node 30% 빨라졌습니다. literal·guards 에서는 차이가 없었습니다. 트리는 조건부 최적화로 둡니다.
5. **ts-pattern 의미를 지키는 검사(`typeof === 'object'`, `in`)의 비용은 작습니다.** `tree` 와 `hand` 의 차이가 0~1.5ns 입니다. 의미를 버려 가며 더 깎을 필요는 없습니다.
6. **V8 에서 `stmt` 가 느렸던 원인은 같은 검사의 반복이었습니다(Q5 해결).** 손으로 쓴 `stmt` 는 갈래마다 `isObj(s)` 를 다시 부릅니다. patty 는 이어진 갈래의 같은 순수 검사를 `if` 하나로 묶어(공통 접두 묶기) fsm 에서 `tree` 수준(8.0 vs 7.6ns)이 됐습니다.
7. **컴파일러 출력(`patty`)은 손으로 쓴 `tree` 와 ±6% 안입니다(M2).** M1 에서 남았던 Bun guards 차이는 `P.array` 를 `every` 콜백 대신 모듈 최상위 루프 함수로 내서 없앴습니다.
8. **`switch` 결정 트리는 따로 만들지 않았습니다.** 공통 접두 묶기만으로 `tree`(손으로 쓴 switch) 수준이 나와, 복잡도에 비해 이득이 없습니다. 측정이 달라지면 다시 봅니다.

### 빌드 속도

`node bench/scripts/build-speed.ts` (시나리오 파일 4개를 200번씩 컴파일, 파일당 평균):

| 경로 | 파일당 |
|---|---|
| oxc 프런트엔드(기본) | 0.78ms |
| Babel 프런트엔드 | 1.55ms |
| 참고: Babel 파싱·출력만(patty 없이) | 0.86ms |
| SWC Wasm 플러그인 | 0.65ms |
| 참고: SWC 타입 제거·출력만(플러그인 없이) | 0.14ms |

SWC 는 ts-pattern 을 쓰지 않는 파일도 AST 를 Wasm 플러그인에 넘기므로 그 비용(파일당 약 0.5ms)이 모든 파일에 듭니다. 플러그인은 1.8MB 입니다.

동적 패턴을 처음 만나면 [TypeScript](https://github.com/microsoft/TypeScript) 언어 서비스를 띄웁니다. 첫 질문은 약 280ms, 그 뒤 파일이 바뀐 다음 다시 묻는 데는 약 10ms 입니다(bench 프로젝트 기준). 동적 패턴이 없는 빌드는 이 비용을 내지 않습니다.

---

## 2. 구조: 코어 + 프런트엔드 플러그인

코어는 파서를 모릅니다. Babel 도 여러 프런트엔드 중 하나입니다.

```
              ┌──────────── 프런트엔드 플러그인 ────────────┐
 소스 ──파싱──▶│ @patty/babel   @patty/oxc   @patty/swc(후순위) │
              │  1. ts-pattern import 추적                    │
              │  2. match 사슬 인식 → MatchSite (코어 IR)      │
              │  3. 코어 출력의 구멍(hole)에 원본 소스 조각 채움 │
              └───────────────────┬───────────────────────────┘
                                  ▼        ┌──── @patty/types ────┐
                                  │◀───────│ TS 타입 검사기로      │
                                  │ 타입 사실│ (파일, 위치) → 사실   │
                                  ▼        └──────────────────────┘
              ┌──────────────── @patty/core ─────────────────┐
              │ 패턴 정규화 → 의미 IR → 최적화 → 출력 전략 선택 │
              │ → Emit IR(구멍 있는 JS 문·식) + 진단            │
              └───────────────────────────────────────────────┘
 번들러 연결: @patty/unplugin (Vite·Rollup·esbuild·webpack·Rspack) — 기본 프런트엔드는 oxc
 그 밖에: @patty/cli, @patty/testkit(ts-pattern 과의 차등 테스트)
```

### 2-1. 경계: 코어가 받는 것과 내놓는 것

코어 입력 `MatchSite`:

- `input`: 입력 식. 원본 조각을 가리키는 불투명 핸들 + 사실(배열 리터럴인지, 원소 수, 부작용 없는 식인지) + 타입 사실.
- `position`: 식이 놓인 자리. `return` / 변수 초기화 / 대입 / 식 문장 / 그 밖의 식.
- `arms`: 갈래 목록. 갈래마다 패턴 여러 개, 선택적 가드, 핸들러.
  - 패턴: 리터럴, 객체·튜플 리터럴, `P.*` 호출, 원본 조각(식별자·멤버 식 같은 동적 값).
  - 핸들러: 원본 조각 + 사실(화살표 함수인지, 매개변수 모양, 식 본문인지, `return` 위치, 순수한지).
- `terminal`: `exhaustive(handler?)` / `otherwise(handler)` / `run()`.

**타입 사실**은 `@patty/types` 가 줍니다. 프런트엔드가 원본 조각의 (파일, 위치)를 넘기면 TypeScript 타입 검사기로 답합니다. 파서와 상관없이 위치로만 묻기 때문에 Babel·oxc·[SWC](https://github.com/swc-project/swc) 가 같은 제공자를 씁니다.
코어가 묻는 사실:

- 동적 패턴 값(`expr`)이 원시값 리터럴 타입인지(→ `Object.is($, expr)` 로 풀 수 있음), 객체 패턴 타입인지(→ 정의를 따라가 펼침).
- 판별 키의 가능한 리터럴 집합(→ 결정 트리에서 남는 갈래 계산).

타입은 패턴을 풀 수 있는지 판단하는 데만 쓰고, 런타임 검사를 빼는 데는 쓰지 않습니다(Q7). `any`·`unknown`·넓은 타입이면 풀 수 없다고 봅니다. 타입 검사기는 빌드 때 항상 켭니다(Q3). tsconfig 가 없으면 빌드 에러입니다.

코어 출력은 **구멍 있는 Emit IR** 입니다. 문·식·임시 변수 선언으로 된 작은 트리이고, 원본 조각이 들어갈 자리는 핸들로만 표시합니다. 프런트엔드가 구멍에 원본 텍스트(또는 AST 노드)를 채워 출력합니다.

이렇게 나누는 이유:

- Babel·oxc·SWC 모두 "원본 조각 + 새 코드" 로 이어 붙이면 되어, 프런트엔드는 인식과 출력만 맡습니다.
- 소스맵은 원본 조각 단위로 보존됩니다([magic-string](https://github.com/Rich-Harris/magic-string) 류 사용).
- 최적화 결정은 한곳(코어)에만 있어, 차등 테스트를 코어 단위로 돌릴 수 있습니다.

### 2-2. 코어 파이프라인

1. **정규화**: `P.string.startsWith('A')` 같은 사슬, `P._`/`P.any`, `.optional()`, `.select()`, `P.union` 중첩 등을 작은 원시 집합으로 풉니다.
   원시: `Literal(v)`, `Typeof(t)`, `Object(keys→pat)`, `Tuple(start, rest?, end)`, `Array(pat)`, `Set`, `Map`, `Record`, `InstanceOf(expr)`, `Guard(fnRef)`, `And`, `Or`, `Not`, `Optional`, `Select(key?, pat)`.
2. **의미 IR**: 갈래마다 "검사 순서 목록 + 선택 바인딩" 으로 낮춥니다. ts-pattern 의 평가 순서(`Reflect.ownKeys` 순서, 튜플은 원소 순서, `every` 의 조기 종료)를 그대로 따릅니다.
3. **최적화**(아래 3절의 가정에 기댐):
   - `in` 검사 제거: 하위 패턴이 `undefined` 를 거부하면 `k in v` 를 뺍니다(`v[k] !== undefined` 이면 `k in v` 가 참이므로).
   - 정적으로 참인 검사 제거: `match([a, b])` 의 `Array.isArray`·길이 검사, 튜플 할당(스칼라 치환).
   - 속성 읽기 공유: 같은 경로는 한 번만 읽어 임시 변수에 둡니다.
   - 공통 접두 묶기(M1): 이어진 갈래가 같은 순수 검사로 시작하면 `if` 하나로 묶습니다. 부작용 있는 인자를 평가하는 갈래 앞에서는 끊습니다.
   - 선택 지연 바인딩(M1): 한 번만, 실패하면 갈래 전체가 실패하는 자리에서 고르는 값은 조건에서 담아 두지 않고 핸들러에서 다시 읽습니다(가정 A1). 가드·P.when 이 있는 갈래에서는 끕니다(사용자 함수가 입력을 바꿀 수 있음).
   - 결정 트리: 같은 경로를 리터럴로 가르는 갈래가 셋 이상이면 `switch`. 갈래 순서(첫 매치 우선)는 지킵니다.
   - 선택 객체 제거: 핸들러가 `({ f }) =>` 처럼 구조 분해하면 객체를 만들지 않습니다.
   - 술어 재배치: `P.when` 술어가 순수하다고 증명될 때(예: 비교식만 있는 화살표 함수)만 순서를 바꿉니다.
4. **출력 전략 선택**(측정 1·2·3에서 나온 순서):
   1. `stmt`: `return match(...)`, `const x = match(...)`, `x = match(...)`, 식 문장. 블록 본문 핸들러는 `return` 자리면 그대로, 변수 자리면 라벨 블록 + 대입으로 인라인.
   2. `ternary`: 그 밖의 식 자리(M2). 임시 변수는 match 를 둘러싼 가장 가까운 함수 안의 문장 앞에 `let` 으로 선언합니다(함수 밖에 두면 가드를 거친 재귀가 덮어씀). 식 본문 핸들러는 매개변수 이름을 새로 바꿔 `(p = 값, 본문)` 으로 인라인하고, 블록 본문 핸들러는 호출합니다.
   3. `iife`: 임시 변수를 둘 함수 본문이 없을 때(매개변수 기본값, 클래스 필드).
5. **진단**: 컴파일하지 못한 곳은 빌드 에러로 냅니다(4절).

### 2-3. SWC 프런트엔드(Rust)

SWC 플러그인은 Rust 로 만든 Wasm 만 돌릴 수 있어 코어를 Rust 로 옮겼습니다(`packages/swc/src/core`, 같은 알고리즘·같은 문자열 출력).
두 코어가 어긋나지 않는지는 같은 종단 시험·퍼징·ts-pattern 테스트로 함께 확인합니다.

- 타입 정보 없음: Wasm 안에 TypeScript 검사기가 없습니다. 같은 파일의 리터럴 `const`·`enum` 멤버만 값 종류를 알고, 나머지 동적 값은 실행 때 원시값인지 봐서(`Object.is`) 아니면 `@patty/runtime` 으로 맞춥니다. `.with(p, x, h)` 의 `x` 가 가드인지 패턴인지 모르면 ts-pattern 처럼 실행 때 `typeof x === 'function'` 으로 가립니다.
- 식별자 문맥: SWC 는 식별자를 이름과 문맥(ctxt)으로 구별하고 끝에 hygiene 이 충돌을 풉니다. 생성 임시 변수는 따로 만든 문맥, 생성 코드의 전역 참조는 unresolved 문맥, 원본 조각·핸들러 매개변수는 원래 문맥을 지킵니다. 그래서 const 패턴을 변수가 가려진 자리로 옮겨도 안전합니다(Babel·oxc 는 그런 자리에서 펼치지 않음).
- 버전: `@swc/core` 1.16.31 과 같은 커밋의 `swc_core` 87.0.1 로 빌드합니다. SWC Wasm 플러그인은 하위 호환이 없어 다른 호스트 버전에서는 읽지 못할 수 있습니다.

### 2-4. 런타임 의존

컴파일된 코드는 `.exhaustive()` 실패 때 ts-pattern 의 `NonExhaustiveError` 를 던집니다. `instanceof` 를 쓰는 기존 코드가 깨지지 않게 하려는 것입니다.
그래서 컴파일 뒤에도 `import { NonExhaustiveError } from 'ts-pattern'` 하나가 남습니다. ts-pattern 이 트리 셰이킹이 잘 안 돼 이것만으로 약 1.5KB(gzip, esbuild 압축 기준)가 들어갑니다(Q9). 비교: `@patty/runtime` 전부 0.65KB, ts-pattern 전부 2.7KB. 모든 `match` 를 풀면 나머지 import 는 지웁니다.

---

## 3. 의미 보존 범위

### 3-1. 그대로 지키는 ts-pattern 동작 (차등 테스트로 고정)

ts-pattern 5.9.2 로 직접 실행해 확인했습니다(`node bench/src/quirks.ts`).

| 동작 | 확인 결과 |
|---|---|
| 리터럴 비교는 `Object.is` | `0` 패턴은 `-0` 에 안 맞음, `NaN` 패턴은 `NaN` 에 맞음 → 숫자 0·NaN 리터럴만 `Object.is`, 나머지는 `===` |
| 객체 패턴은 `typeof v === 'object' && v` 만 통과 | 함수 + `{type}` 은 안 맞음, 배열 + `{length: 2}` 는 맞음 |
| 키 존재는 `in`(프로토타입 체인 포함) | `Object.create({type:'x'})` 이 `{type:'x'}` 에 맞음 |
| 키는 `Reflect.ownKeys` | 심볼 키 패턴도 검사 |
| 선택 없음 → 핸들러 첫 인자는 입력, 익명 `P.select()` → 그 값, 이름 있는 선택 → 객체 | |
| `with(p, guard, h)` 의 가드는 입력을 받음 | 선택 값이 아님 |
| `P.array` 선택은 원소별로 모여 배열, 빈 배열이면 `[]` | |
| 객체 패턴 키는 `Reflect.ownKeys` 순서: 정수 키(오름차순) → 문자열 키 → 심볼 키 | `{b, 0}` 은 `0` 을 먼저 맞춤 → 선택 순서도 그렇게 |
| `P.set`·`P.map`·`P.record` 는 실제로 쓴 선택 키만 만듦(빈 컬렉션이면 키 없음) | 그런 패턴이 있으면 선택을 순서를 지키는 객체에 씀 |
| 가변 튜플은 앞 → 뒤 → 가운데 순서로 맞춤(getSelectionKeys 는 소스 순서) | 두 순서가 갈리면 선택 객체를 실행 순서대로 만듦 |
| `P.map` 은 키가 틀려도 값을 맞춰 봄, `P.record` 는 숫자처럼 보이는 키를 숫자로도 맞춤 | 그 평가 순서 그대로 |
| `[P.matcher]` 를 가진 값(정적 메서드로 구현한 클래스 포함)은 객체·함수보다 먼저 matcher 로 봄 | 런타임 조각으로 맞춤 |
| 객체 키가 없어도 그 자리 패턴이 `P.optional` 이면 통과 | 런타임 조각은 `isOptional` 로 실행 때 판단 |
| `P.select(key, x)` 에서 `x` 가 undefined 면 하위 패턴 없음 | 런타임 값이면 `x === undefined ||` 로 감쌈 |
| 사슬은 차례로 실행됨: 갈래 i 의 인자 평가 → 맞으면 **그 자리에서** 핸들러 호출 → 뒤 갈래·종결 메서드의 인자도 평가 | 기록 순서 `h1, p2, o` → 부작용 있는 인자는 갈래 자리에서 임시 변수에 담고, 맞은 뒤에는 남은 인자를 핸들러 다음에 평가 |

### 3-2. 일부러 바꾸는 것 (가정)

| 가정 | ts-pattern 실제 동작 | patty 동작 | 깨지는 경우 |
|---|---|---|---|
| A1 속성 읽기는 순수하고 결과가 같음 | getter 를 갈래마다 다시 읽음(3갈래 → 3번) | 한 번 읽음 | 읽을 때마다 값이 바뀌거나 부작용 있는 getter, Proxy |
| A2 `v[k] !== undefined` 이면 `k in v` | `in` 을 매번 검사 | 생략 | `has`·`get` 트랩이 서로 어긋나는 Proxy |
| A3 순수 술어는 순서를 바꿔도 됨 | 갈래·키 순서대로 호출 | 덜 부르거나 다른 순서로 부름 | 순수 판정이 틀릴 때(판정은 보수적으로) |

세 가정은 항상 켭니다. 끄는 옵션은 두지 않습니다(Q1). 부작용 있는 getter 나 `has`·`get` 이 어긋나는 Proxy 를 `match` 에 넣는 코드는 지원하지 않으며, 문서에 그렇게 적습니다.

### 3-3. 선택 누출

ts-pattern 은 `P.union` 이나 여러 패턴 `with` 에서 **실패한 대안이 남긴 선택을 지우지 않습니다.**
`match({a:1, b:2}).with(P.union({a: P.select('x'), b: 3}, {b: 2}), s => s)` 는 `{x: 1}` 을 줍니다(두 번째 대안으로 맞았는데 첫 대안의 `x` 가 남음).
타입상 `x` 는 `undefined` 여야 하므로 버그에 가깝지만, **그대로 재현합니다**(Q2). 옵션은 두지 않습니다.
구현: 갈래 안의 대안들이 선택 변수를 공유하고, 대안을 시작할 때 초기화하지 않습니다(ts-pattern 의 `selector` 와 같은 순서로 씀).

---

## 4. 엄격 모드: 풀지 못하면 빌드 에러

기본은 엄격 모드입니다. 아래는 지금 설계로 **풀 수 있는 것**과 **에러로 남는 것**입니다.

풀 수 있음(M3 기준):

- 패턴 인자가 리터럴·객체(심볼 계산 키 포함)·튜플(가변 길이 포함)·`P.*`(`P.set`·`P.map`·`P.record` 포함) 조합인 경우 전부. `P` 의 별칭 `Pattern` 도.
- 같은 모듈의 `const` 에 묶인 패턴 → 정의를 펼침. 안에 함수가 있으면, 함수 밖 변수가 쓰는 자리에서도 같은 바인딩이고 나머지 조각이 다시 대입되지 않는 변수일 때만 펼침(정의 자리는 건드리지 않고 복사).
- 동적 값이지만 원시값이 확실한 경우(TS `enum`·`as const` 멤버 등) → `Object.is($, expr)`.
- 모양을 모르는 동적 값(사용자 `[P.matcher]`, 패턴을 돌려주는 함수, 객체·any 타입) → 그 조각만 `@patty/runtime` (Q8).
- `P.when(fn)`·`P.instanceOf(C)`·가드의 함수·생성자 식 → 원본 조각을 그대로 호출.
- 사슬이 한 식 안에 있는 경우, 그리고 종결 메서드 없이 값을 버리는 문장으로 끝난 사슬.
- `isMatching(p)`·`isMatching(p, v)`.

에러(진단 코드는 가칭):

| 코드 | 경우 | 메시지 방향 |
|---|---|---|
| `PATTY001` | 사슬이 끊김(`const m = match(x); m.with(...)`), 또는 종결 메서드 없이 끝난 사슬의 값을 씀(값이 ts-pattern 의 사슬 객체) | 한 식으로 이어 쓰거나 종결 메서드를 붙이라고 안내 |
| `PATTY002` | 빌드 때 정할 수 없는 구조: `P.select(x)` 의 `x` 가 키인지 패턴인지 모름(문자열일 수 있는 타입), 심볼이 아닌 계산 키 | 리터럴로 쓰라고 안내 |
| `PATTY003` | 스프레드 인자(`.with(...pats, h)`) | |
| `PATTY004` | `P` 를 다른 이름에 담아 씀(`const { string } = P`) | 인식할 수 있게 넓힐지 검토 |
| `PATTY005` | 지원 안 하는 ts-pattern API(`.returnType()` 외 새 API 등) | |
| `PATTY006` | IIFE 로만 풀 수 있는 자리(매개변수 기본값·클래스 필드)의 match 에 await·yield 가 있음 | match 를 함수 본문의 문장으로 꺼내라고 안내 |

`isMatching(pattern, value)`, `isMatching(pattern)` 도 같은 코어로 풀어 술어 함수로 바꿉니다.

### 탈출구: `// patty-ignore` (Q6)

바로 앞에 `// patty-ignore` 주석이 붙은 `match` 식 하나는 컴파일하지 않고 ts-pattern 런타임 그대로 둡니다. 그 파일의 ts-pattern import 는 남습니다.
파일·glob 단위 제외는 두지 않습니다. 빌드가 끝나면 건너뛴 개수와 위치를 한 번 요약해 출력하고, 빌드는 성공으로 끝냅니다.

```
patty: 1284개 match 컴파일, 3개 건너뜀(patty-ignore)
  src/legacy/router.ts:42:10
  src/legacy/router.ts:88:3
  src/plugins/dynamic.ts:17:12
```

---

## 5. 검증 전략

1. **차등 테스트(@patty/testkit)**: 시나리오마다 무작위 입력([fast-check](https://github.com/dubzzz/fast-check))을 만들어 ts-pattern 결과와 컴파일 결과를 비교합니다. 핸들러 호출 횟수·인자, 던진 오류 종류까지 비교합니다. 가정 A1~A3 를 깨는 입력(부작용 있는 getter, Proxy)은 만들지 않습니다.
2. **패턴 생성기**: 패턴 자체도 무작위로 만들어(깊이 제한) 코어를 퍼징합니다.
3. **ts-pattern 테스트 스위트(M3)**: `pnpm conformance` 가 ts-pattern 5.9.2 의 테스트를 받아 patty 없이 한 번, patty(oxc·Babel)로 한 번 돌려 테스트별로 비교합니다. 엄격 모드에서 풀 수 없는 곳은 문장 앞에 `// patty-ignore` 를 자동으로 붙여 나머지로 잽니다. 결과: 두 프런트엔드 모두 446/446, 자동 주석 4곳(값을 쓰는 종결 없는 사슬 3곳, 일부러 틀린 코드 1곳 — 모두 타입 시험 코드).
4. **실사용 코퍼스**: ts-pattern 을 쓰는 공개 저장소 몇 개를 빌드해 에러율(엄격 모드에서 몇 % 가 막히는지)을 잽니다(M4).
5. **벤치 회귀**: `bench/` 시나리오를 컴파일러 출력으로 바꿔, 손으로 쓴 `tree` 대비 ±10% 를 넘으면 실패.

---

## 6. 단계

| 단계 | 내용 | 끝 기준 |
|---|---|---|
| M0 (지금) | 벤치·설계 | 이 문서 + `bench/` |
| M1 (끝남) | 코어: 정규화·의미 IR·`stmt` 출력, Babel 프런트엔드, `@patty/types`(타입 사실 제공자), 핵심 패턴(리터럴, 객체·튜플, P._/string/number/boolean/bigint/symbol/nullish/nonNullable, 문자열·숫자·bigint 가드 사슬, union/intersection/not/when/optional/shape/instanceOf/select, `P.array`), `patty-ignore` | 차등 테스트·퍼징 통과, `bench` 의 `stmt` 이상 |
| M2 (끝남) | `P.array` 루프 도우미, 식 자리 `ternary` 출력, oxc 프런트엔드, `@patty/unplugin`([Vite](https://github.com/vitejs/vite)·[Rollup](https://github.com/rollup/rollup)·[esbuild](https://github.com/evanw/esbuild)·[webpack](https://github.com/webpack/webpack)·[Rspack](https://github.com/web-infra-dev/rspack)), 빌드 끝 요약. (`in` 제거·튜플 스칼라 치환·공통 접두 묶기는 M1 에서 함) | 모든 시나리오 `tree` ±6%, 두 프런트엔드 퍼징 통과, Vite·esbuild 실제 빌드 비교 통과 |
| M3 (끝남) | `P.set`·`P.map`·`P.record`, 가변 튜플, `isMatching`, `Pattern` 별칭, 종결 없는 문장 사슬, 심볼 키, 함수가 든 const 패턴, 런타임 값 패턴(`@patty/runtime`) | ts-pattern 테스트 스위트 446/446(두 프런트엔드) |
| M4 (진행 중) | SWC 프런트엔드(끝남: 코어를 Rust 로 옮긴 Wasm 플러그인, ts-pattern 테스트 446/446), npm 배포 준비. 외부 저장소 코퍼스 측정은 하지 않기로 함 | 세 프런트엔드 적합성·퍼징 통과 |

---

## 7. 결정과 열린 질문

### 결정 (2026-12-18)

| | 질문 | 결정 |
|---|---|---|
| Q1 | 속성 읽기·`in` 검사 | 한 번만 읽고 `in` 을 생략하는 쪽을 기본으로. 반대 동작 옵션은 두지 않음 |
| Q2 | 선택 누출(3-3) | ts-pattern 과 똑같이 재현. 옵션은 두지 않음 |
| Q3 | 타입 정보 | 항상 사용. M1 부터 `@patty/types` 로 코어에 타입 사실을 넘김 |
| Q6 | 탈출구 | `// patty-ignore` 주석(match 하나 단위). 빌드 끝에 개수·위치 출력, 빌드는 성공 |
| Q4 | 기본 프런트엔드 | [unplugin](https://github.com/unjs/unplugin) 기본은 oxc, 옵션으로 Babel |
| Q7 | 타입으로 객체 검사 생략 | 하지 않음. 타입이 틀린 코드(`as` 캐스트 등)에서도 결과가 ts-pattern 과 같아야 함 |
| Q8 | 런타임 값 패턴(사용자 matcher, 패턴을 돌려주는 함수, 객체·any 타입 변수) | 그 조각만 `@patty/runtime`(ts-pattern 의 matchPattern 이식)으로 맞추고 나머지는 컴파일. 빌드 끝 요약에 개수·위치 |
| Q9 | `.exhaustive()` 실패 때 던질 오류 클래스 | ts-pattern 의 `NonExhaustiveError` 그대로(`instanceof` 호환). 이것만으로 약 1.5KB(gzip)가 번들에 들어가지만 의미 일치를 우선 |

### 열린 질문

지금은 없습니다.
