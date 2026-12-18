import { bench, group, run, summary } from 'mitata';
import { writeFileSync, mkdirSync } from 'node:fs';
import { seeded, type Scenario } from './scenario.ts';
import { verify } from './verify.ts';
import { literal } from './scenarios/literal.ts';
import { reducer } from './scenarios/reducer.ts';
import { fsm } from './scenarios/fsm.ts';
import { guards } from './scenarios/guards.ts';
import { loadCompiled, withPatty } from './patty.ts';

const N = 1024;
const compiled = await loadCompiled();
const scenarios: Scenario[] = [literal, reducer, fsm, guards].map((sc) => withPatty(sc, compiled));
const only = process.argv[2];

verify(scenarios, N);

const sink: unknown[] = new Array(N);
for (const sc of scenarios) {
  if (only && sc.name !== only) continue;
  const inputs = sc.makeInputs(seeded(42), N);
  group(`${sc.name} — ${sc.description} (호출 ${N}회)`, () => {
    summary(() => {
      for (const [name, f] of Object.entries(sc.variants)) {
        const b = bench(name, () => {
          for (let i = 0; i < N; i++) sink[i] = f(inputs[i]);
        });
        if (name === 'tsp') b.baseline(true);
      }
    });
  });
}

const res: any = await run();
const runtime = res.context.runtime + ' ' + res.context.version;
const rows = res.benchmarks.flatMap((b: any) =>
  b.runs.map((r: any) => ({ group: res.layout[b.group]?.name, name: r.name, avgNsPerCall: r.stats.avg / N, p75: r.stats.p75 / N })),
);
mkdirSync(new URL('../results', import.meta.url), { recursive: true });
const tag = res.context.runtime;
writeFileSync(new URL(`../results/${tag}.json`, import.meta.url), JSON.stringify({ runtime, cpu: res.context.cpu.name, rows }, null, 2));
