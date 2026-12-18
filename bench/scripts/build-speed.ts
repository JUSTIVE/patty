/**
 * 프런트엔드별 빌드 속도: 시나리오 4개 파일을 여러 번 컴파일해 파일당 평균 시간을 잽니다.
 * 동적 패턴이 없어 타입 검사기는 뜨지 않습니다(그때의 비용은 따로 적음).
 */
import { transformSync } from '@babel/core';
import patty from '@patty/babel';
import { transform } from '@patty/oxc';
import { transformSync as swcTransform } from '@swc/core';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', 'src', 'scenarios');
const files = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.patty.ts')).map((f) => [join(dir, f), readFileSync(join(dir, f), 'utf8')] as const);
const runs = 200;
const time = (label: string, f: (file: string, code: string) => unknown) => {
  for (let i = 0; i < 20; i++) for (const [file, code] of files) f(file, code);
  const t = performance.now();
  for (let i = 0; i < runs; i++) for (const [file, code] of files) f(file, code);
  const per = (performance.now() - t) / (runs * files.length);
  console.log(`${label}: 파일당 ${per.toFixed(3)}ms`);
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
