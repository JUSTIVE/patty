/* 의미 비교는 packages/testkit 의 e2e·퍼징에서 Babel 과 함께 돌립니다. 여기는 oxc 경로만의 확인입니다. */
import { describe, expect, it } from 'vitest';
import { transform } from '../src/index.ts';

describe('oxc 프런트엔드', () => {
  it('ts-pattern 을 쓰지 않는 파일은 파싱 없이 null 입니다', () => {
    expect(transform('a.ts', 'export const x = 1;')).toBeNull();
  });

  it('바뀐 곳만 고치고 소스맵을 냅니다', () => {
    const src = `import { match } from 'ts-pattern';\nconst keep = 1; // 그대로\nexport const f = (x: 'a' | 'b') => match(x).with('a', () => 1).with('b', () => 2).exhaustive();\n`;
    const r = transform('a.ts', src, { sourceMap: true })!;
    expect(r.compiled).toBe(1);
    expect(r.code).toContain('const keep = 1; // 그대로');
    expect(r.code).toMatch(/import \{ NonExhaustiveError as _NonExhaustiveError \} from 'ts-pattern';/);
    expect(r.map?.mappings.length).toBeGreaterThan(0);
  });

  it('JS 파일도 컴파일합니다(TS-ESTree 모양으로 파싱)', () => {
    const r = transform('a.js', `import { match, P } from 'ts-pattern';\nexport const f = (x) => match(x).with({ a: P.number }, () => 1).otherwise(() => 0);\n`)!;
    expect(r.compiled).toBe(1);
    expect(r.code).not.toMatch(/\.with\(/);
  });

  it('주석에만 ts-pattern 이 나오는 파일은 건드리지 않습니다', () => {
    expect(transform('a.js', `// ts-pattern 을 옮긴 것입니다\nexport const x = (a) => a;\n`)).toBeNull();
  });

  it('지역 변수로 가려진 match·P 는 건드리지 않습니다', () => {
    const src = `import { match, P } from 'ts-pattern';\nexport function f(match: any) { return match(1).with(2, () => 3).otherwise(() => 4); }\n`;
    expect(transform('a.ts', src)).toBeNull();
  });
});
