/**
 * 변형마다 별도 프로세스에서 3번 재 중앙값을 results/<런타임>.json 에 씁니다.
 * 한 프로세스에서 변형들을 이어 재면 앞에 잰 변형이 유리해지는 순서 효과가 있어(특히 V8) 이렇게 잽니다.
 * 쓰기: node scripts/bench-all.ts [node|bun ...]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { fsm } from '../src/scenarios/fsm.ts';
import { guards } from '../src/scenarios/guards.ts';
import { literal } from '../src/scenarios/literal.ts';
import { reducer } from '../src/scenarios/reducer.ts';

const root = join(import.meta.dirname, '..');
const runtimes = process.argv.slice(2).length ? process.argv.slice(2) : ['node', 'bun'];
const scenarios = [literal, reducer, fsm, guards];
const swc = existsSync(join(root, 'src', 'scenarios', 'literal.patty-swc.ts'));
const variants = (sc: { variants: Record<string, unknown> }) => ['tsp', 'patty', 'patty-babel', ...(swc ? ['patty-swc'] : []), ...Object.keys(sc.variants).filter((v) => v !== 'tsp')];

for (const rt of runtimes) {
  const rows: { group: string; name: string; avgNsPerCall: number; samples: number[] }[] = [];
  for (const sc of scenarios) {
    for (const v of variants(sc)) {
      const args = rt === 'node' ? ['--expose-gc', '--allow-natives-syntax', 'src/run.ts', sc.name, v] : ['src/run.ts', sc.name, v];
      const samples = [1, 2, 3].map(() => {
        const out = execFileSync(rt, args, { cwd: root, encoding: 'utf8' });
        return Number(/RESULT ([\d.]+)/.exec(out)![1]);
      }).sort((a, b) => a - b);
      rows.push({ group: `${sc.name} — ${sc.description}`, name: v, avgNsPerCall: samples[1]!, samples });
      console.log(`${rt} ${sc.name} ${v} ${samples[1]!.toFixed(2)}`);
    }
  }
  const version = execFileSync(rt, ['--version'], { encoding: 'utf8' }).trim();
  mkdirSync(join(root, 'results'), { recursive: true });
  writeFileSync(join(root, 'results', `${rt}.json`), JSON.stringify({ runtime: `${rt} ${version}`, cpu: cpus()[0]?.model, method: '변형마다 별도 프로세스, 3회 중앙값', rows }, null, 2));
}
