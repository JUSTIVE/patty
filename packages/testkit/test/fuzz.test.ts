/**
 * 무작위 패턴·무작위 입력 차등 퍼징입니다.
 * 패턴과 핸들러로 match 소스를 만들고, patty 로 컴파일한 것과 ts-pattern 런타임 결과를 비교합니다.
 * 핸들러는 [갈래 번호, 선택, 선택 === 입력] 을 돌려 선택 값·키 순서·누출까지 드러냅니다.
 */
import { transformSync } from '@babel/core';
import modulesCommonjs from '@babel/plugin-transform-modules-commonjs';
import presetTypescript from '@babel/preset-typescript';
import patty from '@patty/babel';
import { createTypeProvider } from '@patty/types';
import * as fc from 'fast-check';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const require_ = createRequire(import.meta.url);
const FILE = join(import.meta.dirname, 'fuzz-case.ts');

function build(source: string, withPatty: boolean): Record<string, any> {
  const typeProvider = createTypeProvider({ files: { [FILE]: source } });
  const code = transformSync(source, {
    filename: FILE, babelrc: false, configFile: false,
    plugins: [...(withPatty ? [[patty, { typeProvider }] as [typeof patty, object]] : []), modulesCommonjs],
    presets: [presetTypescript],
  })!.code!;
  const module = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', code)(require_, module, module.exports);
  return module.exports;
}

function show(v: unknown): string {
  const seen = new WeakSet();
  return JSON.stringify(v, (_k, x) => {
    if (x === undefined) return '<undefined>';
    if (typeof x === 'number' && (Object.is(x, -0) || Number.isNaN(x))) return Object.is(x, -0) ? '<-0>' : '<NaN>';
    if (typeof x === 'bigint') return `${x}n`;
    if (typeof x === 'function') return `<fn ${Object.keys(x).join(',')}>`;
    if (x && typeof x === 'object') {
      if (seen.has(x)) return '<cycle>';
      seen.add(x);
      if (!Array.isArray(x) && Object.getPrototypeOf(x) !== Object.prototype) return { '<proto>': Object.getPrototypeOf(x), ...x };
    }
    return x;
  });
}

function outcome(f: () => unknown): string {
  try {
    return 'ok ' + show(f());
  } catch (e: any) {
    return `throw ${e?.constructor?.name}: ${e?.message}`;
  }
}

// ── 값 생성 ─────────────────────────────────────────────────────

const KEYS = ['a', 'b', 'type'] as const;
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
    fc.array(tie('p'), { maxLength: 3 }).map((xs) => `[${xs.join(', ')}]`),
    fc.tuple(tie('p'), tie('p')).map(([a, b]) => `P.union(${a}, ${b})`),
    fc.tuple(tie('p'), tie('p')).map(([a, b]) => `P.intersection(${a}, ${b})`),
    tie('p').map((a) => `P.not(${a})`),
    tie('p').map((a) => `P.optional(${a})`),
    tie('p').map((a) => `P.shape(${a})`),
    tie('p').map((a) => `P.array(${a})`),
    fc.constant('P.array()'),
    tie('p').map((a) => `P.select(${a})`),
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

const source = fc.record({
  arms: fc.array(arm, { minLength: 1, maxLength: 4 }),
  exhaustive: fc.boolean(),
  position: fc.constantFrom(...(Object.keys(POSITIONS) as (keyof typeof POSITIONS)[])),
}).map(({ arms, exhaustive, position }) => {
  const withs = arms.map((a, i) => {
    const args = [...a.patterns, ...(a.guard ? ['(v: any) => !Array.isArray(v)'] : []), `(s: any, i: any) => [${i}, s, s === i]`];
    return `.with(${args.join(', ')})`;
  });
  const end = exhaustive ? '.exhaustive()' : `.otherwise((v: any) => ['otherwise', v])`;
  return `import { match, P } from 'ts-pattern';\n${POSITIONS[position](`(match(x) as any)${withs.join('')}${end}`)}`;
});

describe('차등 퍼징', () => {
  it('무작위 패턴·입력에서 ts-pattern 과 결과가 같습니다', () => {
    fc.assert(
      fc.property(source, fc.array(value, { minLength: 30, maxLength: 30 }), (src, inputs) => {
        // `as any` 는 ts-pattern 타입 검사를 피하려는 것이라, 컴파일 대상 소스에서는 뺍니다.
        const plain = src.replace('(match(x) as any)', 'match(x)');
        const ours = build(plain, true).f;
        const ref = build(plain, false).f;
        for (const x of inputs) {
          const a = outcome(() => ours(x));
          const b = outcome(() => ref(x));
          if (a !== b) throw new Error(`불일치\n소스: ${plain}\n입력: ${show(x)}\npatty: ${a}\nts-pattern: ${b}`);
        }
      }),
      { numRuns: Number(process.env.FUZZ_RUNS ?? 300), seed: process.env.FUZZ_SEED ? Number(process.env.FUZZ_SEED) : undefined },
    );
  }, 120_000);
});
