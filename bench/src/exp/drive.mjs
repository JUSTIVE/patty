// 변형마다 별도 프로세스로 3번 재서 중앙값을 냅니다.
import { execFileSync } from 'node:child_process';
const VARS = JSON.parse(process.env.VARS ?? 'null') ?? { literal: ['patty', 'switch'], reducer: ['patty', 'switch', 'iife'], fsm: ['patty', 'iife', 'inlinePred', 'outlined'], guards: ['patty', 'inlinePred', 'iife'] };
for (const rt of ['node', 'bun']) {
  console.log(`## ${rt}`);
  for (const [s, vs] of Object.entries(VARS)) {
    const out = vs.map((v) => {
      const xs = [1, 2, 3].map(() => {
        const line = execFileSync(rt, ['src/exp/engine.ts', s, v], { encoding: 'utf8' }).trim().split('\n').at(-1);
        return Number(/=([\d.]+)/.exec(line)[1]);
      }).sort((a, b) => a - b);
      return `${v}=${xs[1].toFixed(2)}`;
    });
    console.log(`${s.padEnd(8)} ${out.join('  ')}`);
  }
}
