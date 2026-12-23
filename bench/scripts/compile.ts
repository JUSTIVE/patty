/**
 * 시나리오 파일을 세 프런트엔드로 컴파일합니다(생성 파일, 커밋하지 않음).
 * - <이름>.patty.ts: oxc(기본) — 타입 표기 남김
 * - <이름>.patty-babel.ts: Babel — 타입 표기 남김
 * - <이름>.patty-swc.ts: SWC Wasm 플러그인 — 타입을 지운 JS(.ts 로 써도 Node·Bun 이 읽음). packages/swc 빌드가 없으면 건너뜀
 * run.ts 는 각 파일의 tsp 변형을 patty·patty-babel·patty-swc 변형으로 더해 잽니다.
 */
import { transformSync } from '@babel/core';
import patty from '@justive/patty-babel';
import { transform } from '@justive/patty-oxc';
import { createTypeProvider } from '@justive/patty-types';
import { transformSync as swcTransform } from '@swc/core';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WASM = join(import.meta.dirname, '..', '..', 'packages', 'swc', 'target', 'wasm32-wasip1', 'release', 'patty_swc.wasm');
const dir = join(import.meta.dirname, '..', 'src', 'scenarios');
const provider = createTypeProvider({ tsconfig: join(import.meta.dirname, '..', 'tsconfig.json') });
const hasSwc = existsSync(WASM);
if (!hasSwc) console.warn(`SWC 플러그인이 없어 patty-swc 를 건너뜁니다: ${WASM} (pnpm build:swc)`);

const frontends: [suffix: string, label: string, run: (filename: string, source: string) => string][] = [
  ['patty', 'oxc', (filename, source) => transform(filename, source, { typeProvider: () => provider })?.code ?? source],
  ['patty-babel', 'babel', (filename, source) => transformSync(source, {
    filename, babelrc: false, configFile: false,
    plugins: [[patty, { typeProvider: provider }]],
    parserOpts: { plugins: ['typescript'] },
  })!.code!],
  ...(hasSwc ? [['patty-swc', 'swc', (filename: string, source: string) => swcTransform(source, {
    filename, jsc: { parser: { syntax: 'typescript' }, target: 'es2022', experimental: { plugins: [[WASM, {}]] } },
  }).code] as [string, string, (f: string, s: string) => string]] : []),
];

for (const name of readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.includes('.patty'))) {
  const filename = join(dir, name);
  const source = readFileSync(filename, 'utf8');
  for (const [suffix, label, run] of frontends) {
    const code = run(filename, source);
    writeFileSync(join(dir, name.replace(/\.ts$/, `.${suffix}.ts`)), `// 생성 파일: bench/scripts/compile.ts 가 ${name} 을 patty(${label})로 컴파일한 결과입니다.\n${code}\n`);
  }
  console.log(`${name}: ${frontends.map(([, l]) => l).join('·')} 로 컴파일`);
}
