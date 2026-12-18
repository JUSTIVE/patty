/**
 * 기준(ts-pattern 런타임)과 patty 실행 결과를 테스트별로 비교합니다.
 * vitest 를 JSON 리포터로 두 번 돌린 결과를 읽습니다.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..');
const run = (config: string, out: string, env: Record<string, string> = {}) => {
  try {
    execFileSync('npx', ['vitest', 'run', '--config', config, '--reporter=json', `--outputFile=${out}`], { cwd: dir, stdio: 'ignore', env: { ...process.env, ...env } });
  } catch { /* 실패한 테스트가 있으면 0 이 아닌 코드로 끝납니다 */ }
  const r = JSON.parse(readFileSync(join(dir, out), 'utf8'));
  const m = new Map<string, string>();
  for (const f of r.testResults) for (const t of f.assertionResults) m.set(`${f.name.split('/tests/')[1]} > ${t.fullName}`, t.status);
  return m;
};
const base = run('vitest.baseline.ts', 'upstream/base.json');
const ignored = JSON.parse(readFileSync(join(dir, 'upstream', 'ignored.json'), 'utf8')) as unknown[];
for (const frontend of ['oxc', 'babel', 'swc']) {
  const ours = frontend === 'swc' ? run('vitest.swc.ts', 'upstream/swc.json') : run('vitest.patty.ts', `upstream/${frontend}.json`, { FRONTEND: frontend });
  const passed = [...base].filter(([, s]) => s === 'passed');
  const same = passed.filter(([k]) => ours.get(k) === 'passed');
  console.log(`${frontend}: 기준 통과 ${passed.length}개 중 ${same.length}개 통과 (patty-ignore ${ignored.length}곳)`);
  for (const [k] of passed.filter(([k]) => ours.get(k) !== 'passed')) console.log(`  달라짐: ${k} (${ours.get(k) ?? '없음'})`);
}
