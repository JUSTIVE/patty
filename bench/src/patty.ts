import type { Scenario } from './scenario.ts';

/** scripts/compile.ts 가 만든 `<이름>.patty.ts` 를 읽습니다. 없으면 빈 목록입니다. */
export async function loadCompiled(): Promise<Map<string, Scenario>> {
  const out = new Map<string, Scenario>();
  for (const name of ['literal', 'reducer', 'fsm', 'guards']) {
    try {
      const mod = await import(`./scenarios/${name}.patty.ts`);
      out.set(name, mod[name]);
    } catch {
      console.warn(`${name}.patty.ts 가 없습니다. 먼저 pnpm --filter @patty/bench compile 을 실행하세요.`);
    }
  }
  return out;
}

/** 컴파일된 tsp 변형을 `patty` 변형으로, tsp 바로 뒤에 넣습니다. */
export function withPatty(sc: Scenario, compiled: Map<string, Scenario>): Scenario {
  const c = compiled.get(sc.name);
  if (!c) return sc;
  const { tsp, ...rest } = sc.variants;
  return { ...sc, variants: { tsp: tsp!, patty: c.variants.tsp!, ...rest } };
}
