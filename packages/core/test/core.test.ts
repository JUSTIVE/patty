// @ts-nocheck — 기준 호출은 ts-pattern 타입이 막는 런타임 경계 사례(여러 패턴 with 의 두 번째 인자 등)를 일부러 씁니다.
import { match, P } from 'ts-pattern';
import { describe, expect, it } from 'vitest';
import type { MatchSite, Position } from '../src/index.ts';
import { arr, build, call, Holes, lit, obj, outcome, pm } from './harness.ts';

const INPUTS: unknown[] = [
  0, -0, NaN, 1, 'a', '', true, null, undefined, 10n,
  {}, { a: 1 }, { a: 1, b: 2 }, { a: 1, b: 3 }, { a: 'Ann', b: 1 }, { a: 5, b: 1 }, { a: undefined }, { b: 2 },
  [], [1], [1, 2], ['x', 'y'],
  { type: 'inc', by: 2 }, { type: 'set' }, { type: 'set', value: 7 }, { type: 'mul', factor: 3 }, { type: 'noop' },
  Object.assign(() => 0, { a: 1 }), Object.create({ a: 1 }),
];

const POSITIONS: Position[] = ['return', 'assign', 'statement', 'expression'];

/** 같은 match 를 ts-pattern 과 컴파일 결과로 돌려 결과(또는 오류)를 비교합니다. */
function same(name: string, make: (h: Holes, position: Position) => MatchSite, reference: (x: any) => unknown, inputs = INPUTS) {
  describe(name, () => {
    for (const [position, ternary] of [...POSITIONS.filter((p) => p !== 'statement').map((p) => [p, false] as const), ['expression', true] as const]) {
      it(ternary ? 'expression(삼항)' : position, () => {
        const h = new Holes();
        const { fn, code } = build(h, make(h, position), ['x'], ternary);
        for (const x of inputs) {
          expect(outcome(() => fn(x)), `입력 ${String(x)}\n${code}`).toBe(outcome(() => reference(x)));
        }
      });
    }
  });
}

same(
  '리터럴: Object.is 의미(0·-0·NaN)',
  (h, position) => ({
    input: h.expr('x'), position,
    arms: [
      { k: 'with', patterns: [lit(0)], handler: h.arrow([], `'zero'`) },
      { k: 'with', patterns: [lit(-0)], handler: h.arrow([], `'minus zero'`) },
      { k: 'with', patterns: [lit(NaN)], handler: h.arrow([], `'nan'`) },
      { k: 'with', patterns: [lit(null), lit(undefined)], handler: h.arrow(['v'], `'nullish ' + v`) },
    ],
    terminal: { k: 'otherwise', handler: h.arrow(['x'], `'other'`) },
  }),
  (x) => match<any>(x).with(0, () => 'zero').with(-0, () => 'minus zero').with(NaN, () => 'nan')
    .with(null, undefined, (v) => 'nullish ' + v).otherwise(() => 'other'),
);

same(
  '리듀서: select·select(key)·union·in 검사',
  (h, position) => ({
    input: h.expr('x'), position,
    arms: [
      { k: 'with', patterns: [obj({ type: lit('inc'), by: call(pm('select')) })], handler: h.arrow(['by'], 'by + 1') },
      { k: 'with', patterns: [obj({ type: lit('set'), value: call(pm('select')) })], handler: h.arrow(['v'], `['set', v]`) },
      {
        k: 'with', patterns: [obj({ type: lit('mul'), factor: call(pm('select'), lit('f')) })],
        handler: h.arrow([{ k: 'obj', props: [{ key: 'f', local: 'f' }], text: '{ f }' }], 'f * 2'),
      },
      { k: 'with', patterns: [obj({ type: call(pm('union'), lit('noop'), lit('ping')) })], handler: h.arrow(['s', 'i'], `[s === i, 'noop']`) },
    ],
    terminal: { k: 'otherwise', handler: h.arrow(['v'], `'otherwise'`) },
  }),
  (x) => match<any>(x)
    .with({ type: 'inc', by: P.select() }, (by) => by + 1)
    .with({ type: 'set', value: P.select() }, (v) => ['set', v])
    .with({ type: 'mul', factor: P.select('f') }, ({ f }) => f * 2)
    .with({ type: P.union('noop', 'ping') }, (s, i) => [s === i, 'noop'])
    .otherwise(() => 'otherwise'),
);

same(
  '선택 누출: union 의 실패한 대안, 여러 패턴 with',
  (h, position) => ({
    input: h.expr('x'), position,
    arms: [
      {
        k: 'with',
        patterns: [call(pm('union'), obj({ a: call(pm('select'), lit('x')), b: lit(3) }), obj({ b: lit(2) }))],
        handler: h.arrow(['s'], `['union', s]`),
      },
      {
        k: 'with',
        patterns: [obj({ a: call(pm('select'), lit('y')), b: lit(9) }), obj({ b: lit(1) })],
        handler: h.arrow(['s', 'i'], `['multi', s, s === i]`),
      },
      {
        k: 'with',
        patterns: [call(pm('union'), obj({ a: call(pm('select'), lit('z'), pm('string')), b: lit(1) }), obj({ a: lit(5) }))],
        handler: h.arrow(['s'], `['buffered', s]`),
      },
    ],
    terminal: { k: 'otherwise', handler: h.arrow([], `'none'`) },
  }),
  (x) => match<any>(x)
    .with(P.union({ a: P.select('x'), b: 3 }, { b: 2 }), (s) => ['union', s])
    .with({ a: P.select('y'), b: 9 }, { b: 1 }, (s, i) => ['multi', s, s === i])
    .with(P.union({ a: P.select('z', P.string), b: 1 }, { a: 5 }), (s) => ['buffered', s])
    .otherwise(() => 'none'),
);

same(
  'P.not·optional·가드 사슬·nullish·instanceOf·shape',
  (h, position) => ({
    input: h.expr('x'), position,
    arms: [
      { k: 'with', patterns: [obj({ a: call(pm('string', 'startsWith'), lit('A')) })], handler: h.arrow([], `'A-string'`) },
      { k: 'with', patterns: [obj({ a: call(pm('number', 'between'), lit(1), lit(4)) })], handler: h.arrow([], `'1..4'`) },
      { k: 'with', patterns: [obj({ a: call(pm('optional'), call(pm('select'), pm('number'))) })], handler: h.arrow(['s'], `['opt', s]`) },
      { k: 'with', patterns: [call(pm('instanceOf'), h.expr('Array'))], handler: h.arrow([], `'array'`) },
      { k: 'with', patterns: [call(pm('shape'), obj({ b: call(pm('select')) }))], handler: h.arrow(['s', 'i'], `['shape', s === i]`) },
      { k: 'with', patterns: [call(pm('not'), pm('nullish'))], handler: h.arrow([], `'not nullish'`) },
    ],
    terminal: { k: 'otherwise', handler: h.arrow([], `'none'`) },
  }),
  (x) => match<any>(x)
    .with({ a: P.string.startsWith('A') }, () => 'A-string')
    .with({ a: P.number.between(1, 4) }, () => '1..4')
    .with({ a: P.optional(P.select(P.number)) }, (s) => ['opt', s])
    .with(P.instanceOf(Array), () => 'array')
    .with(P.shape({ b: P.select() }), (s, i) => ['shape', s === i])
    .with(P.not(P.nullish), () => 'not nullish')
    .otherwise(() => 'none'),
);

same(
  'exhaustive: NonExhaustiveError 와 메시지',
  (h, position) => ({
    input: h.expr('x'), position,
    arms: [{ k: 'with', patterns: [lit(1)], handler: h.arrow([], `'one'`) }],
    terminal: { k: 'exhaustive' },
  }),
  (x) => match<any>(x).with(1, () => 'one').exhaustive(),
  [1, 2, 'x', { a: 1 }],
);

describe('튜플 입력 match([s, e])', () => {
  const cases: [any, any][] = [
    [{ status: 'loading', startTime: 2000 }, { type: 'cancel' }],
    [{ status: 'loading', startTime: 10 }, { type: 'cancel' }],
    [{ status: 'loading' }, { type: 'success', data: 'd' }],
    [{ status: 'idle' }, { type: 'fetch' }],
    [{ status: 'loading' }, { type: 'fetch' }],
    [null, { type: 'fetch' }],
  ];
  const reference = (s: any, e: any) =>
    match<any>([s, e])
      .with([{ status: 'loading' }, { type: 'success' }], ([, ev]) => ({ status: 'success', data: ev.data }))
      .with([{ status: P.not('loading') }, { type: 'fetch' }], () => ({ status: 'loading' }))
      .with([{ status: 'loading', startTime: P.when((t) => t > 1000) }, { type: 'cancel' }], () => ({ status: 'idle' }))
      .with(P._, (all) => ['same', all.length])
      .exhaustive();

  it('결과가 같고, 갈래에서 배열을 만들지 않습니다', () => {
    const h = new Holes();
    const site: MatchSite = {
      input: arr(h.expr('s'), h.expr('e')), position: 'return',
      arms: [
        {
          k: 'with', patterns: [arr(obj({ status: lit('loading') }), obj({ type: lit('success') }))],
          handler: h.arrow([{ k: 'arr', elems: [null, 'ev'], text: '[, ev]' }], `{ status: 'success', data: ev.data }`),
        },
        { k: 'with', patterns: [arr(obj({ status: call(pm('not'), lit('loading')) }), obj({ type: lit('fetch') }))], handler: h.arrow([], `{ status: 'loading' }`) },
        {
          k: 'with',
          patterns: [arr(obj({ status: lit('loading'), startTime: call(pm('when'), h.arrow(['t'], 't > 1000', { closed: true })) }), obj({ type: lit('cancel') }))],
          handler: h.arrow([], `{ status: 'idle' }`),
        },
        { k: 'with', patterns: [pm('_')], handler: h.arrow(['all'], `['same', all.length]`) },
      ],
      terminal: { k: 'exhaustive' },
    };
    const { fn, code } = build(h, site, ['s', 'e']);
    for (const [s, e] of cases) expect(outcome(() => fn(s, e)), code).toBe(outcome(() => reference(s, e)));
    // P._ 갈래만 튜플 전체를 쓰므로 배열은 그 갈래를 위해 한 번만 만듭니다.
    expect(code.match(/= \[\$in0, \$in1\]/g)?.length).toBe(1);
    // 닫힌 술어는 모듈 최상위로 올라갑니다.
    expect(code).toMatch(/^const \$fn\d+ = \(t\) =>/m);
  });
});

describe('평가 순서', () => {
  it('부작용 있는 패턴 인자는 앞 갈래가 맞아도 순서대로 한 번씩 평가합니다', () => {
    const h = new Holes();
    const site: MatchSite = {
      input: h.expr('x'), position: 'return',
      arms: [
        { k: 'with', patterns: [lit('a')], handler: h.arrow([], `log.push('h1')`) },
        { k: 'with', patterns: [h.expr(`(log.push('p2'), 'b')`, { pure: false, valueKind: 'string' })], handler: h.arrow([], `log.push('h2')`) },
      ],
      terminal: { k: 'otherwise', handler: h.expr(`(log.push('o'), () => log.push('h3'))`, { pure: false }) },
    };
    const { fn } = build(h, site, ['x', 'log']);
    const log: string[] = [];
    fn('a', log);
    const ref: string[] = [];
    match<any>('a').with('a', () => ref.push('h1')).with((ref.push('p2'), 'b'), () => ref.push('h2')).otherwise((ref.push('o'), () => ref.push('h3')));
    expect(log).toEqual(ref);
  });
});

describe('가드가 입력을 바꿀 때', () => {
  it('선택은 가드 전에 읽은 값입니다', () => {
    const h = new Holes();
    const site: MatchSite = {
      input: h.expr('x'), position: 'return',
      arms: [{ k: 'with', patterns: [obj({ a: call(pm('select')) })], guard: h.arrow(['v'], '(v.a = 2, true)'), handler: h.arrow(['a'], 'a') }],
      terminal: { k: 'otherwise', handler: h.arrow([], '0') },
    };
    const { fn } = build(h, site, ['x']);
    const ref = match<any>({ a: 1 }).with({ a: P.select() }, (v) => ((v.a = 2), true), (a) => a).otherwise(() => 0);
    expect(fn({ a: 1 })).toBe(ref);
  });
});
