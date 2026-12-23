/**
 * 무작위 패턴·무작위 입력 차등 퍼징입니다.
 * 패턴과 핸들러로 match 소스를 만들고, 각 프런트엔드(Babel·oxc)로 컴파일한 것과 ts-pattern 런타임 결과를 비교합니다.
 * 핸들러는 [갈래 번호, 선택, 선택 === 입력] 을 돌려 선택 값·키 순서·누출까지 드러냅니다.
 */
import * as fc from 'fast-check';
import { describe, it } from 'vitest';
import { compile, FRONTENDS, load, outcome, show } from '../src/index.ts';

// ── 값 생성 ─────────────────────────────────────────────────────

const KEYS = ['a', 'b', 'type', '0'] as const;
const STRINGS = ['a', 'b', 'Ann', ''];
const NUMBERS = [0, -0, NaN, 1, 2, -1, 1.5];

const primitive = fc.oneof(
  fc.constantFrom(...STRINGS), fc.constantFrom(...NUMBERS), fc.boolean(),
  fc.constant(null), fc.constant(undefined), fc.constant(1n),
);
const value: fc.Arbitrary<unknown> = fc.letrec<{ v: unknown }>((tie) => ({
  v: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    primitive,
    fc.dictionary(fc.constantFrom(...KEYS), tie('v'), { maxKeys: 3 }),
    fc.array(tie('v'), { maxLength: 3 }),
    fc.dictionary(fc.constantFrom(...KEYS), tie('v'), { maxKeys: 2 }).map((o) => Object.assign(() => 0, o)),
    fc.dictionary(fc.constantFrom(...KEYS), tie('v'), { maxKeys: 2 }).map((o) => Object.create(o)),
    fc.array(tie('v'), { maxLength: 3 }).map((xs) => new Set(xs)),
    fc.array(fc.tuple(tie('v'), tie('v')), { maxLength: 3 }).map((es) => new Map(es)),
  ),
})).v;

// ── 패턴 소스 생성 ───────────────────────────────────────────────

const lit = fc.oneof(
  fc.constantFrom(...STRINGS).map((s) => JSON.stringify(s)),
  fc.constantFrom('0', '-0', 'NaN', '1', '2', '-1', '1.5', 'true', 'false', 'null', 'undefined', '1n'),
);
const leaf = fc.oneof(
  lit,
  fc.constantFrom(
    'P._', 'P.string', 'P.number', 'P.boolean', 'P.nullish', 'P.nonNullable', 'P.bigint',
    `P.string.startsWith('A')`, 'P.string.minLength(1)', 'P.number.gte(1)', 'P.number.between(0, 2)', 'P.number.int()',
    'P.when((v) => typeof v === "number" && v > 0)', 'P.instanceOf(Array)', 'P.select()',
  ),
  fc.constantFrom(...KEYS).map((k) => `P.select(${JSON.stringify(k)})`),
);
const pattern: fc.Arbitrary<string> = fc.letrec<{ p: string }>((tie) => ({
  p: fc.oneof(
    { depthSize: 'small', maxDepth: 3 },
    leaf,
    fc.dictionary(fc.constantFrom(...KEYS), tie('p'), { minKeys: 1, maxKeys: 3 }).map(
      (o) => `{ ${Object.entries(o).map(([k, v]) => `${k}: ${v}`).join(', ')} }`,
    ),
    // 정적으로 못 푸는 구문(런타임 값 스프레드, 리터럴 배열 스프레드, 문자열 계산 키)은 그 구문만 런타임 패턴이 됩니다.
    fc.tuple(tie('p'), fc.constantFrom(...KEYS), tie('p')).map(([o, k, v]) => `{ ...RT<{ ${k}: ${o} }>RT, b: ${v} }`),
    fc.tuple(tie('p'), tie('p')).map(([a, b]) => `P.union(...[${a}, ${b}])`),
    fc.tuple(fc.constantFrom(...KEYS), tie('p')).map(([k, v]) => `{ [String(${JSON.stringify(k)})]: ${v} }`),
    fc.array(tie('p'), { maxLength: 3 }).map((xs) => `[${xs.join(', ')}]`),
    fc.tuple(tie('p'), tie('p')).map(([a, b]) => `P.union(${a}, ${b})`),
    fc.tuple(tie('p'), tie('p')).map(([a, b]) => `P.intersection(${a}, ${b})`),
    tie('p').map((a) => `P.not(${a})`),
    tie('p').map((a) => `P.optional(${a})`),
    tie('p').map((a) => `P.shape(${a})`),
    // 런타임 값 패턴: 모듈의 let 변수(타입 any)에 담아 쓰므로 patty 가 그 조각을 @justive/patty-runtime 으로 맞춥니다.
    tie('p').map((a) => `RT<${a}>RT`),
    tie('p').map((a) => `P.array(${a})`),
    fc.constant('P.array()'),
    tie('p').map((a) => `P.set(${a})`),
    fc.constant('P.set()'),
    fc.tuple(tie('p'), tie('p')).map(([k, v]) => `P.map(${k}, ${v})`),
    fc.constant('P.map()'),
    tie('p').map((a) => `P.record(${a})`),
    fc.tuple(tie('p'), tie('p')).map(([k, v]) => `P.record(${k}, ${v})`),
    fc.tuple(fc.array(tie('p'), { maxLength: 2 }), tie('p'), fc.array(tie('p'), { maxLength: 2 })).map(
      ([start, rest, end]) => `[${[...start, `...P.array(${rest})`, ...end].join(', ')}]`,
    ),
    // P.select(x) 의 x 가 any 면 키인지 패턴인지 빌드 때 몰라 PATTY002 이므로 런타임 값은 넣지 않습니다.
    tie('p').filter((a) => !a.startsWith('RT<')).map((a) => `P.select(${a})`),
    fc.tuple(fc.constantFrom(...KEYS), tie('p')).map(([k, a]) => `P.select(${JSON.stringify(k)}, ${a})`),
  ),
})).p;

const arm = fc.oneof(
  { weight: 4, arbitrary: pattern.map((p) => ({ patterns: [p], guard: false })) },
  { weight: 1, arbitrary: fc.array(pattern, { minLength: 2, maxLength: 3 }).map((ps) => ({ patterns: ps, guard: false })) },
  { weight: 1, arbitrary: pattern.map((p) => ({ patterns: [p], guard: true })) },
);

/** match 식을 놓을 자리입니다. 자리마다 출력 모양(문장·삼항)이 다릅니다. */
const POSITIONS = {
  return: (m: string) => `export const f = (x: any) => ${m};`,
  expression: (m: string) => `export const f = (x: any) => [${m}][0];`,
  assignExpr: (m: string) => `export function f(x: any) { let out: any; out = ${m}; return out; }`,
  assign: (m: string) => `export function f(x: any) { const r = ${m}; return r; }`,
};

// 판별 유니온 모양: 같은 키(type)를 리터럴과 비교하는 갈래가 이어지게 해 switch 출력을 겪게 합니다(같은 리터럴 반복 포함).
const discArm = fc.tuple(
  fc.constantFrom('"a"', '"b"', '"Ann"', '1', '2', 'true', 'null'),
  fc.option(fc.tuple(fc.constantFrom('a', 'b', '0'), pattern), { nil: undefined }),
  fc.boolean(),
).map(([lit, extra, guard]) => ({
  patterns: [`{ type: ${lit}${extra ? `, ${extra[0]}: ${extra[1]}` : ''} }`],
  guard,
}));
type ArmSpec = { patterns: string[]; guard: boolean };
const armList: fc.Arbitrary<ArmSpec[]> = fc.oneof(
  { weight: 3, arbitrary: fc.array(arm as fc.Arbitrary<ArmSpec>, { minLength: 1, maxLength: 4 }) },
  { weight: 2, arbitrary: fc.tuple(fc.array(arm as fc.Arbitrary<ArmSpec>, { maxLength: 1 }), fc.array(discArm, { minLength: 3, maxLength: 6 }), fc.array(arm as fc.Arbitrary<ArmSpec>, { maxLength: 1 })).map(([a, d, b]) => [...a, ...d, ...b]) },
);

const source = fc.record({
  arms: armList,
  exhaustive: fc.boolean(),
  position: fc.constantFrom(...(Object.keys(POSITIONS) as (keyof typeof POSITIONS)[])),
}).map(({ arms, exhaustive, position }) => {
  const withs = arms.map((a, i) => {
    const args = [...a.patterns, ...(a.guard ? ['(v: any) => !Array.isArray(v)'] : []), `(s: any, i: any) => [${i}, s, s === i]`];
    return `.with(${args.join(', ')})`;
  });
  const end = exhaustive ? '.exhaustive()' : `.otherwise((v: any) => ['otherwise', v])`;
  // 첫 갈래의 첫 패턴으로 isMatching 두 꼴도 같이 비교합니다.
  const first = arms[0]!.patterns[0]!;
  const extra = `\nexport const g = (x: any) => isMatching(${first} as any, x);\nexport const h = isMatching(${first} as any);`;
  let body = `${POSITIONS[position](`(match(x) as any)${withs.join('')}${end}`)}${extra}`;
  const lets: string[] = [];
  // 안쪽부터 RT<...>RT 를 let 변수로 꺼냅니다.
  for (let m; (m = /RT<((?:(?!RT<)[\s\S])*?)>RT/.exec(body)); ) {
    const name = `__rt${lets.length}`;
    lets.push(`let ${name}: any = ${m[1]};`);
    body = body.slice(0, m.index) + name + body.slice(m.index + m[0].length);
  }
  return `import { isMatching, match, P } from 'ts-pattern';\n${lets.join('\n')}\n${body}`;
});

describe('차등 퍼징', () => {
  // fast-check 5 의 assert 는 Promise 를 돌려줍니다. 기다리지 않으면 실패가 테스트 실패로 잡히지 않습니다.
  it.each(FRONTENDS)('%s: 무작위 패턴·입력에서 ts-pattern 과 결과가 같습니다', async (frontend) => {
    await fc.assert(
      fc.property(source, fc.array(value, { minLength: 30, maxLength: 30 }), (src, inputs) => {
        // `as any` 는 ts-pattern 타입 검사를 피하려는 것이라, 컴파일 대상 소스에서는 뺍니다.
        const plain = src.replace('(match(x) as any)', 'match(x)');
        const code = compile(frontend, plain);
        // 런타임 ts-pattern 호출이 남았으면(컴파일을 건너뛰었으면) 비교가 의미 없으므로 실패로 봅니다.
        // (런타임 값 패턴을 담는 let 선언은 P 를 계속 씁니다.)
        if (/\.with\(|_tsPattern\.(match|isMatching)\b/.test(code)) throw new Error(`컴파일되지 않음(${frontend})\n${plain}\n${code}`);
        const ours = load(code);
        const ref = load(compile('none', plain));
        for (const fn of ['f', 'g', 'h'] as const) {
          for (const x of inputs) {
            const a = outcome(() => ours[fn](x));
            const b = outcome(() => ref[fn](x));
            if (a !== b) throw new Error(`불일치(${frontend}, ${fn})\n소스: ${plain}\n입력: ${show(x)}\npatty: ${a}\nts-pattern: ${b}`);
          }
        }
      }),
      { numRuns: Number(process.env.FUZZ_RUNS ?? 300), seed: process.env.FUZZ_SEED ? Number(process.env.FUZZ_SEED) : undefined },
    );
  }, 300_000);
});
