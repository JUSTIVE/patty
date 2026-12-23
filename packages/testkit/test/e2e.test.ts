/**
 * 프런트엔드 공용 종단 시험입니다. 같은 소스를 각 프런트엔드로 컴파일한 것과 ts-pattern 런타임 결과를 비교합니다.
 */
import { describe, expect, it } from 'vitest';
import { P } from 'ts-pattern';
import { compile, FRONTENDS, load, outcome, pattyOutput } from '../src/index.ts';

const P_select = () => P.select();

const VALUES: unknown[] = [
  0, -0, NaN, 1, 42, 'a', 'Ann', '', true, false, null, undefined, 10n,
  {}, { type: 'inc', by: 2 }, { type: 'dec', by: 1 }, { type: 'set' }, { type: 'set', value: 7 }, { type: 'mul', factor: 3 },
  { type: 'noop' }, { type: 'ping' }, { type: 'unknown' }, { a: 1, b: 2 }, { a: 'x', b: 3 },
  { name: 'Alice', age: 30, role: 'admin', tags: ['a'] }, { name: null, age: 5, role: 'user' }, { name: 'Bo', age: 10, role: 'guest' },
  { name: 'Avery', age: 40, role: 'user', tags: ['x', 1] }, [], [1, 2], ['a', 'b'], () => 0,
  { type: 'q', by: 1 }, { kind: 'a' }, { kind: 'z', n: 3 }, 'x', { a: { status: 'ok' } }, { b: { status: 1 }, a: {} },
];


describe.each(FRONTENDS)('%s', (frontend) => {
  /** 소스의 export 함수마다 VALUES 를 넣어 patty 결과와 ts-pattern 결과를 비교합니다. */
  function same(name: string, source: string, args: (v: unknown) => unknown[] = (v) => [v]) {
    it(name, () => {
      const code = compile(frontend, source);
      const reference = load(compile('none', source));
      const ours = load(code);
      expect(code).not.toMatch(/\.with\(/);
      for (const fn of Object.keys(reference)) {
        for (const v of VALUES) {
          expect(outcome(() => ours[fn](...args(v))), `${fn}(${String(v)})\n${code}`).toBe(outcome(() => reference[fn](...args(v))));
        }
      }
    });
  }

  describe('자리별 출력', () => {
    const ARMS = `
      .with({ type: 'inc', by: P.select() }, (by) => state + by)
      .with({ type: 'dec', by: P.select() }, (by) => state - by)
      .with({ type: 'set', value: P.select() }, (v) => v)
      .with({ type: 'mul', factor: P.select('f') }, ({ f }) => state * f)
      .with({ type: P.union('noop', 'ping') }, () => state)
      .otherwise(() => -1)`;
    same('return·화살표 식 본문·assign·statement·expression', `
      import { match, P } from 'ts-pattern';
      const state = 10;
      export function ret(action: any) { return match(action)${ARMS}; }
      export const arrow = (action: any) => match(action)${ARMS};
      export function assign(action: any) { const r = match(action)${ARMS}; return ['r', r]; }
      export function stmt(action: any) { const log: unknown[] = []; match(action).with({ type: P.string }, (a) => { log.push(a.type); }).otherwise(() => { log.push('none'); }); return log; }
      export function expr(action: any) { return [1, match(action)${ARMS}, 2]; }
    `);
  });

  describe('의미', () => {
    same('리터럴 Object.is·nullish·여러 패턴', `
      import { match } from 'ts-pattern';
      export const f = (x: any) => match(x).with(0, () => 'zero').with(-0, () => 'mzero').with(NaN, () => 'nan')
        .with(null, undefined, (v) => 'nullish:' + v).with(10n, () => 'big').otherwise((v) => typeof v);
    `);

    same('가드 사슬·P.when·P.not·P.array 없이', `
      import { match, P } from 'ts-pattern';
      export const f = (u: any) => match(u)
        .with({ role: 'admin', age: P.number.gte(18) }, (u) => 'admin:' + u.name)
        .with({ name: P.nullish }, () => 'anon')
        .with({ role: P.union('user', 'guest'), age: P.when((a) => a < 13) }, () => 'child')
        .with({ name: P.string.startsWith('A').minLength(3) }, (u) => 'A:' + u.name)
        .with({ role: P.not('guest') }, () => 'member')
        .otherwise(() => 'guest');
    `);

    same('선택 누출(union·여러 패턴 with)', `
      import { match, P } from 'ts-pattern';
      export const f = (x: any) => match(x)
        .with(P.union({ a: P.select('x'), b: 3 }, { b: 2 }), (s) => ['u', s])
        .with({ a: P.select('y'), b: 9 }, { type: P.select('t') }, (s, i) => ['m', s, s === i])
        .otherwise(() => 'none');
    `);

    same('with(pattern, guard, handler)·.when()·exhaustive', `
      import { match, P } from 'ts-pattern';
      export const f = (x: any) => match(x)
        .with({ type: P.string }, (v) => v.type.length > 3, (s, v) => ['long', s === v])
        .when((v) => typeof v === 'number', (v, w) => ['num', v === w])
        .with(P.string, () => 'str')
        .exhaustive();
    `);

    same('튜플 입력과 중첩 match', `
      import { match, P } from 'ts-pattern';
      export const f = (x: any) => match([x, typeof x])
        .with([{ type: 'set' }, 'object'], ([v]) => match(v).with({ value: P.select() }, (n) => 'set:' + n).otherwise(() => 'set?'))
        .with([P._, 'number'], ([n]) => n > 0 ? 'pos' : 'nonpos')
        .with([P.nullish, P._], () => 'nullish')
        .otherwise(([, t]) => 'other:' + t);
    `);

    same('식 자리 임시 변수: for 머리·문장 하나 자리·라벨', `
      import { match, P } from 'ts-pattern';
      export function f(x: any) {
        const out: unknown[] = [];
        for (let i = [match(x).with(P.number, (n) => n).otherwise(() => 0)][0]; i < 3; i++) out.push(i);
        if (x) out.push([match(x).with(P.string, (s) => s.length).otherwise(() => -1)][0]);
        outer: for (const k of [1, 2]) {
          for (const j of [1, 2]) {
            if ([match(j).with(2, () => true).otherwise(() => false)][0]) continue outer;
            out.push(k * j);
          }
        }
        const g = (y: any): any => [match(y).with(P.number.gt(0), (n) => g(n - 1)).otherwise(() => 'done')][0];
        out.push(g(typeof x === 'number' ? Math.min(x, 5) : 0));
        return out;
      }
    `);

    it('isMatching: boolean 을 돌려주고, 부작용 있는 패턴 인자는 술어를 만들 때 한 번만 평가합니다', () => {
      const src = `
        import { isMatching, P } from 'ts-pattern';
        export let made = 0;
        const make = () => (made++, (v: any) => v.length);
        export const isNamed = isMatching({ name: P.when(make()) });
        export const check = (x: any, min: number) => isMatching({ n: P.number.gte(min) }, x);
      `;
      const code = compile(frontend, src);
      expect(code).not.toMatch(/_tsPattern\.isMatching/);
      const ours = load(code);
      const ref = load(compile('none', src));
      for (const v of [{ name: 'ab' }, { name: '' }, {}, null]) expect(ours.isNamed(v)).toBe(ref.isNamed(v));
      expect(ours.isNamed({ name: 'ab' })).toBe(true);
      expect(ours.made).toBe(ref.made);
      for (const [x, m] of [[{ n: 3 }, 2], [{ n: 1 }, 2], [{}, 0]] as const) expect(ours.check(x, m)).toBe(ref.check(x, m));
    });

    same('Pattern 별칭·종결 없는 문장 사슬', `
      import { match, Pattern } from 'ts-pattern';
      export function f(x: any) {
        const log: unknown[] = [];
        match(x).with(Pattern.number, (n) => { log.push(['num', n]); }).with(Pattern.string, (s) => { log.push(['str', s]); });
        return log;
      }
    `);

    same('키 순서(Reflect.ownKeys: 정수 키 먼저)와 심볼 키', `
      import { match, P } from 'ts-pattern';
      const S = Symbol('s');
      export const f = (x: any) => match(x)
        .with({ b: P.select('b'), 0: P.select('zero'), a: P.select('a') }, (s) => ['order', Object.keys(s)])
        .with({ [S]: P.select() }, (v) => ['sym', v])
        .otherwise(() => 'none');
      export const g = (x: any) => f(x && typeof x === 'object' ? { ...x, [S]: x.type } : x);
    `);

    same('const 패턴 안의 함수는 옮겨도 뜻이 같을 때 펼칩니다', `
      import { match, P } from 'ts-pattern';
      const LIMIT = 3;
      const isBig = P.when((n: unknown) => typeof n === 'number' && n > LIMIT);
      const nullable = P.union(null, undefined);
      export const f = (x: any) => match(x).with(isBig, () => 'big').with(nullable, () => 'nullish').with(P.not(nullable), () => 'other').exhaustive();
    `);

    same('스프레드: const 객체·배열은 펼치고, 그 밖은 그 구문만 런타임 패턴으로', `
      import { match, P } from 'ts-pattern';
      const base = { type: P.string } as const;
      const KINDS = ['a', 'b'] as const;
      let dyn: any = { kind: P.select('k') };
      let more: any[] = ['x', 'y'];
      export const f = (x: any) => match(x)
        .with({ ...base, by: P.number }, (v) => ['base', v.by])
        .with({ kind: P.union(...KINDS) }, (v) => ['kinds', v.kind])
        .with({ ...dyn, n: P.select('n') }, (s) => ['dyn', s])
        .with(P.union(...more), (v) => ['more', v])
        .otherwise(() => 'none');
    `);

    same('계산된 문자열 키는 그 객체만 런타임 패턴으로', `
      import { match, P } from 'ts-pattern';
      export const f = (x: any) => {
        const out: unknown[] = [];
        for (const key of ['a', 'b'] as string[]) {
          out.push(match(x).with({ [key]: { status: P.select() } }, (s) => [key, s]).otherwise(() => null));
        }
        return out;
      };
    `);

    same('변수 대입 자리의 런타임 조각이 쓰는 P import 는 남깁니다', `
      import { match, P } from 'ts-pattern';
      let extra: any = { a: 'a' };
      export function f(x: any) { const r = match(x).with({ ...extra, b: P.select() }, (b) => ['b', b]).otherwise(() => 'none'); return r; }
    `);

    same('블록 본문 핸들러·exhaustive(handler)', `
      import { match, P } from 'ts-pattern';
      export function f(x: any) {
        return match(x)
          .with(P.number, (n) => { if (n > 10) return 'big'; const half = n / 2; return 'half:' + half; })
          .with(P.string, (s) => { s = s + '!'; return s; })
          .exhaustive(() => 'fallback');
      }
    `);
  });

  describe('동적 패턴(타입 정보)', () => {
    same('TS enum·as const 객체 멤버', `
      import { match } from 'ts-pattern';
      enum Kind { A = 'a', B = 'Ann' }
      const Num = { Zero: 0, One: 1 } as const;
      declare const shadow: number;
      export const f = (x: any) => match(x).with(Kind.A, () => 'A').with(Kind.B, () => 'B').with(Num.Zero, () => 'zero').with(Num.One, () => 'one').otherwise(() => '-');
    `);

    it('모양을 모르는 동적 패턴은 그 조각만 @justive/patty-runtime 으로 맞춥니다', () => {
      const src = `
        import { match, P } from 'ts-pattern';
        export const f = (x: any, pat: object) => match(x).with({ a: pat, b: P.select() }, (b) => ['hit', b]).otherwise(() => 0);
      `;
      const code = compile(frontend, src);
      expect(code).toMatch(/@justive\/patty-runtime/);
      const ours = load(code).f;
      const ref = load(compile('none', src)).f;
      const pats = [{ k: 1 }, { k: P_select() }, 1, null];
      for (const pat of pats) for (const x of [{ a: { k: 1 }, b: 2 }, { a: 1, b: 3 }, { a: null }, {}]) {
        expect(outcome(() => ours(x, pat))).toBe(outcome(() => ref(x, pat)));
      }
    });

    it('const 패턴 안 함수가 쓰는 변수가 쓰는 자리에서 가려지면 펼치지 않고 런타임 조각으로 맞춥니다', () => {
      const src = `
        import { match, P } from 'ts-pattern';
        const LIMIT = 3;
        const isBig = P.when((n: number) => n > LIMIT);
        export const f = (x: any, LIMIT: number) => match(x).with(isBig, () => 'big').otherwise(() => '-');
      `;
      const code = compile(frontend, src);
      // SWC 는 hygiene 이 바인딩을 지켜 가려져도 안전하게 펼칩니다(그래서 런타임 조각이 필요 없음).
      if (frontend !== 'swc') expect(code).toMatch(/@justive\/patty-runtime/);
      for (const x of [1, 5, 'a']) expect(load(code).f(x, 100)).toBe(load(compile('none', src)).f(x, 100));
    });

    it('[P.matcher] 를 구현한 클래스(정적 메서드 포함)는 함수가 아니라 사용자 matcher 로 봅니다', () => {
      const src = `
        import { match, P } from 'ts-pattern';
        export class Some { constructor(public value: unknown) {} static [P.matcher]() { return { match: (i: unknown) => ({ matched: i instanceof Some }) }; } }
        export const f = (x: any) => match(x).with(Some, () => 'some').otherwise(() => '-');
      `;
      const ours = load(compile(frontend, src));
      expect(ours.f(new ours.Some(1))).toBe('some');
      expect(ours.f({})).toBe('-');
    });

    it('같은 모듈의 const 패턴은 펼칩니다', () => {
      const src = `
        import { match, P } from 'ts-pattern';
        const inc = { type: 'inc', by: P.number } as const;
        export const f = (x: any) => match(x).with(inc, () => 'inc').otherwise(() => '-');
      `;
      // 패턴 상수 선언은 남지만(P 를 계속 씀), match 는 펼친 패턴으로 컴파일됩니다.
      const code = compile(frontend, src);
      expect(code).toMatch(/_in\d*\.type === "inc" && typeof _in\d*\.by === "number"/);
      expect(load(code).f({ type: 'inc', by: 1 })).toBe('inc');
    });
  });

  describe('출력 모양', () => {
    it('모두 풀리면 match·P import 를 지우고, exhaustive 가 있으면 NonExhaustiveError 만 남깁니다', () => {
      const out = pattyOutput(frontend, `
        import { match, P } from 'ts-pattern';
        export const f = (x: 'a' | 'b') => match(x).with('a', () => 1).with('b', () => 2).exhaustive();
      `).code;
      expect(out).toMatch(/import \{ NonExhaustiveError as _NonExhaustiveError\d* \} from ['"]ts-pattern['"]/);
      expect(out).not.toMatch(/\bmatch\b|\bP\b/);
    });

    it('갇힌 변수가 없는 술어는 모듈 최상위로 올립니다', () => {
      const out = pattyOutput(frontend, `
        import { match, P } from 'ts-pattern';
        export function f(x: number, limit: number) {
          return match(x).with(P.when((n) => n > 100), () => 'huge').with(P.when((n) => n > limit), () => 'big').otherwise(() => 'small');
        }
      `).code;
      // 프런트엔드마다 괄호 모양만 다릅니다(Babel 은 다시 찍고, oxc 는 원본을 그대로 씀).
      expect(out).toMatch(/^\s*const _fn\d* = \(*n\)?\s*=>\s*n > 100\)*;/m);
      expect(out).toMatch(/\(+n\)?\s*=>\s*n > limit\)+\(_in\d*\)/);
    });

    it('patty-ignore 가 붙은 match 는 그대로 두고 보고합니다', () => {
      const { code: ts, compiled, ignored } = pattyOutput(frontend, `
        import { match, P } from 'ts-pattern';
        export const f = (x: any) => {
          // patty-ignore
          const a = match(x).with(1, () => 'one').otherwise(() => 'x');
          const b = match(x).with(1, () => 'ONE').otherwise(() => 'X');
          return a + b;
        };
      `);
      // SWC 플러그인은 개수 보고를 돌려줄 길이 없습니다.
      if (frontend !== 'swc') expect({ compiled, ignored }).toMatchObject({ compiled: 1, ignored: [{ line: 5 }] });
      expect(ts).toMatch(/\.with\(1/);
      expect(load(compile('none', ts)).f(1)).toBe('oneONE');
    });

    it('사슬이 끊기면 PATTY001 입니다', () => {
      expect(() => compile(frontend, `
        import { match } from 'ts-pattern';
        export const f = (x: any) => { const m = match(x); return m.with(1, () => 1).otherwise(() => 0); };
      `)).toThrow(/PATTY001/);
    });

    it('식 자리에서도 await 를 쓸 수 있습니다(삼항 출력)', async () => {
      const src = `
        import { match, P } from 'ts-pattern';
        export const f = async (x: any) => [match(await x).with(1, () => 'one').with(P.number, (n) => n * 2).otherwise(() => 0)];
      `;
      const code = compile(frontend, src);
      expect(code).not.toMatch(/=> \{\s*throw|\(\(\) =>/);
      const ours = load(code).f;
      const ref = load(compile('none', src)).f;
      for (const v of [1, 2, 'x']) expect(await ours(Promise.resolve(v))).toEqual(await ref(Promise.resolve(v)));
    });

    it('매개변수 기본값 안의 match 는 IIFE 로 냅니다(임시 변수를 둘 함수 본문이 없음)', () => {
      const src = `
        import { match } from 'ts-pattern';
        export function f(x: any, y = match(x).with(1, () => 'one').otherwise(() => 'other')) { return y; }
      `;
      const code = compile(frontend, src);
      expect(code).toMatch(/\(\(\) => \{/);
      expect(load(code).f(1)).toBe('one');
    });
  });
});
