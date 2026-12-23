/**
 * 프런트엔드별 빌드 속도: 시나리오 4개 파일을 여러 번 컴파일해 파일당 평균 시간을 잽니다.
 * 시나리오에는 동적 패턴이 없어 타입 검사기가 뜨지 않습니다. 검사기 비용은 끝에서 따로 잽니다
 * (매개변수 값을 패턴으로 쓰는 match 를 덧붙여 첫 질의와 바뀐 파일 다시 검사를 잼).
 */
import { transformSync } from '@babel/core';
import patty from '@justive/patty-babel';
import { transform } from '@justive/patty-oxc';
import { createTypeProvider } from '@justive/patty-types';
import { transformSync as swcTransform } from '@swc/core';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', 'src', 'scenarios');
const files = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.includes('.patty')).map((f) => [join(dir, f), readFileSync(join(dir, f), 'utf8')] as const);
const runs = 200;
const results: { label: string; msPerFile: number }[] = [];
const time = (label: string, f: (file: string, code: string) => unknown) => {
  for (let i = 0; i < 20; i++) for (const [file, code] of files) f(file, code);
  const t = performance.now();
  for (let i = 0; i < runs; i++) for (const [file, code] of files) f(file, code);
  const per = (performance.now() - t) / (runs * files.length);
  console.log(`${label}: 파일당 ${per.toFixed(3)}ms`);
  results.push({ label, msPerFile: per });
};
time('oxc', (file, code) => transform(file, code));
time('babel', (file, code) =>
  transformSync(code, { filename: file, babelrc: false, configFile: false, plugins: [[patty, {}]], parserOpts: { plugins: ['typescript'] } }));
time('babel(patty 없이 파싱·출력만)', (file, code) =>
  transformSync(code, { filename: file, babelrc: false, configFile: false, parserOpts: { plugins: ['typescript'] } }));
const WASM = join(import.meta.dirname, '..', '..', 'packages', 'swc', 'target', 'wasm32-wasip1', 'release', 'patty_swc.wasm');
const swcOpts = (plugins: [string, object][]) => ({ jsc: { parser: { syntax: 'typescript' as const }, target: 'es2022' as const, experimental: { plugins } } });
time('swc(Wasm 플러그인)', (file, code) => swcTransform(code, { filename: file, ...swcOpts([[WASM, {}]]) }));
time('swc(플러그인 없이 타입 제거·출력만)', (file, code) => swcTransform(code, { filename: file, ...swcOpts([]) }));

// 타입 검사기: 새 제공자로 첫 질의(언어 서비스 생성 포함), 그 뒤 파일을 조금씩 바꿔 10번 다시 컴파일한 중앙값.
const checker = (() => {
  const [file, code] = files.find(([f]) => f.endsWith('guards.ts'))!;
  const dyn = `\nexport const dyn = (u: { role: string }, role: string) => match(u).with({ role }, () => 1).otherwise(() => 0);\n`;
  const provider = createTypeProvider({ tsconfig: join(import.meta.dirname, '..', 'tsconfig.json') });
  let t = performance.now();
  transform(file, code + dyn, { typeProvider: () => provider });
  const firstMs = performance.now() - t;
  const changed: number[] = [];
  for (let i = 0; i < 10; i++) {
    t = performance.now();
    transform(file, `${code}${dyn}export const n${i} = ${i};\n`, { typeProvider: () => provider });
    changed.push(performance.now() - t);
  }
  changed.sort((a, b) => a - b);
  return { firstMs, changedMs: changed[5]! };
})();
console.log(`타입 검사기: 첫 질의 ${checker.firstMs.toFixed(0)}ms, 바뀐 파일 ${checker.changedMs.toFixed(1)}ms`);
writeFileSync(join(import.meta.dirname, '..', 'results', 'build-speed.json'), JSON.stringify({ rows: results, checker }, null, 2));
