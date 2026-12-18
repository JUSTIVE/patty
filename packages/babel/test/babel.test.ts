import { describe, expect, it } from 'vitest';
import { compile, load, outcome, pattyOnly } from './run.ts';

/* 의미 비교 시험은 packages/testkit/test/e2e.test.ts 에서 Babel·oxc 둘 다로 돌립니다. 여기는 Babel 경로만의 빠른 확인입니다. */
describe('출력 모양', () => {
  it('모두 풀리면 match·P import 를 지우고, exhaustive 가 있으면 NonExhaustiveError 만 남깁니다', () => {
    const out = pattyOnly(`
      import { match, P } from 'ts-pattern';
      export const f = (x: 'a' | 'b') => match(x).with('a', () => 1).with('b', () => 2).exhaustive();
    `);
    expect(out).toMatch(/import \{ NonExhaustiveError as _NonExhaustiveError \} from 'ts-pattern'/);
    expect(out).not.toMatch(/\bmatch\b|\bP\b/);
  });

  it('갇힌 변수가 없는 술어는 모듈 최상위로 올립니다', () => {
    const out = pattyOnly(`
      import { match, P } from 'ts-pattern';
      export function f(x: number, limit: number) {
        return match(x).with(P.when((n) => n > 100), () => 'huge').with(P.when((n) => n > limit), () => 'big').otherwise(() => 'small');
      }
    `);
    expect(out).toMatch(/^const _fn = n => n > 100;/m);
    expect(out).toMatch(/\(n => n > limit\)\(_in\)/);
  });

  it('patty-ignore 가 붙은 match 는 그대로 두고 보고합니다', () => {
    const { code, report } = compile(`
      import { match, P } from 'ts-pattern';
      export const f = (x: any) => {
        // patty-ignore
        const a = match(x).with(1, () => 'one').otherwise(() => 'x');
        const b = match(x).with(1, () => 'ONE').otherwise(() => 'X');
        return a + b;
      };
    `);
    expect(report).toMatchObject({ compiled: 1, ignored: [{ line: 5 }] });
    expect(code).toMatch(/\.with\(1/);
    expect(load(code).f(1)).toBe('oneONE');
  });

  it('사슬이 끊기면 PATTY001 입니다', () => {
    expect(() => compile(`
      import { match } from 'ts-pattern';
      export const f = (x: any) => { const m = match(x); return m.with(1, () => 1).otherwise(() => 0); };
    `)).toThrow(/PATTY001/);
  });

  it('식 자리에서도 await 를 쓸 수 있습니다(삼항 출력)', async () => {
    const src = `
      import { match, P } from 'ts-pattern';
      export const f = async (x: any) => [match(await x).with(1, () => 'one').with(P.number, (n) => n * 2).otherwise(() => 0)];
    `;
    const { code } = compile(src);
    expect(code).not.toMatch(/=> \{\s*throw|\(\(\) =>/);
    const ours = load(code).f;
    const ref = load(compile(src, false).code).f;
    for (const v of [1, 2, 'x']) expect(await ours(Promise.resolve(v))).toEqual(await ref(Promise.resolve(v)));
  });

  it('매개변수 기본값 안의 match 는 IIFE 로 냅니다(임시 변수를 둘 함수 본문이 없음)', () => {
    const src = `
      import { match } from 'ts-pattern';
      export function f(x: any, y = match(x).with(1, () => 'one').otherwise(() => 'other')) { return y; }
    `;
    const { code } = compile(src);
    expect(code).toMatch(/\(\(\) => \{/);
    expect(load(code).f(1)).toBe('one');
  });
});
