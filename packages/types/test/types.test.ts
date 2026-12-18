import { describe, expect, it } from 'vitest';
import { createTypeProvider } from '../src/index.ts';

const SRC = `
enum Color { Red = 'red', Blue = 'blue' }
enum Num { A, B }
const Status = { Active: 'active', Off: 0 } as const;
declare const s: string, n: number, b: boolean, big: bigint, maybe: string | undefined, sn: string | number;
declare const o: { a: number }, f: () => void, u: unknown, a: any;
class K {}
function g<T extends string>(t: T) { return t; }
export const probes = [Color.Red, Num.A, Status.Active, Status.Off, s, n, b, big, maybe, sn, o, f, u, a, K, null, undefined, 'lit', 1];
`;

describe('valueKind', () => {
  const tp = createTypeProvider({ files: { '/virtual/a.ts': SRC } });
  const base = SRC.indexOf('= [', SRC.indexOf('export const probes'));
  const at = (expr: string) => {
    const esc = expr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = new RegExp(`[\\[ ]${esc}[,\\]]`).exec(SRC.slice(base));
    if (!m) throw new Error(`probe ${expr} 없음`);
    const start = base + m.index + 1;
    return tp.valueKind('/virtual/a.ts', start, start + expr.length);
  };
  it.each([
    ['Color.Red', 'string'], ['Num.A', 'number'], ['Status.Active', 'string'], ['Status.Off', 'number'],
    ['s', 'string'], ['n', 'number'], ['b', 'boolean'], ['big', 'bigint'], ['maybe', 'nullish'], ['sn', 'primitive'],
    ['o', 'object'], ['f', 'function'], ['u', 'unknown'], ['a', 'unknown'], ['K', 'function'],
    ['null', 'nullish'], ['undefined', 'nullish'], ["'lit'", 'string'], ['1', 'number'],
  ])('%s → %s', (expr, kind) => {
    expect(at(expr)).toBe(kind);
  });

  it('setFile 로 바뀐 코드 기준으로 다시 답합니다', () => {
    const next = SRC.replace('declare const s: string', 'declare const s: { x: 1 }');
    tp.setFile('/virtual/a.ts', next);
    const start = next.indexOf(' s, n,', next.indexOf('export const probes')) + 1;
    expect(tp.valueKind('/virtual/a.ts', start, start + 1)).toBe('object');
  });

  it('tsconfig 가 없으면 처음 물을 때 오류입니다', () => {
    const none = createTypeProvider({ tsconfig: '/nope/tsconfig.json' });
    expect(() => none.valueKind('/x.ts', 0, 1)).toThrow(/tsconfig/);
  });
});
