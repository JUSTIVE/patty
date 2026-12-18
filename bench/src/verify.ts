import { seeded, type Scenario } from './scenario.ts';

/** 모든 변형이 같은 입력에서 tsp 와 같은 결과를 내는지 봅니다(skipVerify 제외). */
export function verify(scenarios: Scenario[], n: number): void {
  let failed = 0;
  for (const sc of scenarios) {
    const inputs = sc.makeInputs(seeded(42), n);
    const expected = inputs.map((x) => JSON.stringify(sc.variants.tsp!(x)));
    for (const [name, f] of Object.entries(sc.variants)) {
      if (name === 'tsp' || sc.skipVerify?.includes(name)) continue;
      for (let i = 0; i < n; i++) {
        const got = JSON.stringify(f(inputs[i]));
        if (got !== expected[i]) {
          failed++;
          console.error(`[불일치] ${sc.name}/${name} 입력 ${JSON.stringify(inputs[i])}: 기대 ${expected[i]}, 실제 ${got}`);
          break;
        }
      }
    }
  }
  if (failed) throw new Error(`변형 ${failed}개가 ts-pattern 과 다른 결과를 냈습니다.`);
  console.log('검증: 모든 변형이 ts-pattern 과 같은 결과를 냅니다.');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { literal } = await import('./scenarios/literal.ts');
  const { reducer } = await import('./scenarios/reducer.ts');
  const { fsm } = await import('./scenarios/fsm.ts');
  const { guards } = await import('./scenarios/guards.ts');
  const { loadCompiled, withPatty } = await import('./patty.ts');
  const compiled = await loadCompiled();
  verify([literal, reducer, fsm, guards].map((sc) => withPatty(sc, compiled)), 4096);
}
