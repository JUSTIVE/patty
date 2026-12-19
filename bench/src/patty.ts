import type { Scenario } from './scenario.ts';

/** scripts/compile.ts 가 만든 생성 파일의 접미사(프런트엔드)입니다. */
export const PATTY_VARIANTS = ['patty', 'patty-babel', 'patty-swc'] as const;

/** 시나리오별·프런트엔드별 컴파일 결과를 읽습니다. 없는 파일은 건너뜁니다. */
export async function loadCompiled(): Promise<Map<string, Map<string, Scenario>>> {
  const out = new Map<string, Map<string, Scenario>>();
  for (const name of ['literal', 'reducer', 'fsm', 'guards']) {
    const m = new Map<string, Scenario>();
    for (const v of PATTY_VARIANTS) {
      try {
        m.set(v, (await import(`./scenarios/${name}.${v}.ts`))[name]);
      } catch {
        if (v === 'patty') console.warn(`${name}.patty.ts 가 없습니다. 먼저 pnpm --filter @patty/bench compile 을 실행하세요.`);
      }
    }
    out.set(name, m);
  }
  return out;
}

/** 컴파일된 tsp 변형을 patty·patty-babel·patty-swc 변형으로, tsp 바로 뒤에 넣습니다. */
export function withPatty(sc: Scenario, compiled: Map<string, Map<string, Scenario>>): Scenario {
  const m = compiled.get(sc.name);
  if (!m) return sc;
  const { tsp, ...rest } = sc.variants;
  const pattys = Object.fromEntries([...m].map(([v, c]) => [v, c.variants.tsp!]));
  return { ...sc, variants: { tsp: tsp!, ...pattys, ...rest } };
}
