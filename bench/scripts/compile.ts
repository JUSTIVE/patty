/**
 * 시나리오 파일을 patty 로 컴파일해 `<이름>.patty.ts` 로 씁니다. 타입 표기는 그대로 둡니다.
 * 기본 프런트엔드(oxc)를 씁니다. `--babel` 이면 Babel, `--swc` 면 SWC 플러그인(packages/swc 빌드 필요)을 씁니다.
 * run.ts 는 컴파일된 파일의 tsp 변형을 `patty` 변형으로 더해 잽니다.
 */
import { transformSync } from '@babel/core';
import patty from '@patty/babel';
import { transform } from '@patty/oxc';
import { transformSync as swcTransform } from '@swc/core';
import { createTypeProvider } from '@patty/types';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const babel = process.argv.includes('--babel');
const useSwc = process.argv.includes('--swc');
const WASM = join(import.meta.dirname, '..', '..', 'packages', 'swc', 'target', 'wasm32-wasip1', 'release', 'patty_swc.wasm');
const dir = join(import.meta.dirname, '..', 'src', 'scenarios');
const tsconfig = join(import.meta.dirname, '..', 'tsconfig.json');
const provider = createTypeProvider({ tsconfig });
for (const name of readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.patty.ts'))) {
  const filename = join(dir, name);
  const source = readFileSync(filename, 'utf8');
  let code: string;
  let compiled: number;
  if (useSwc) {
    // SWC 는 타입을 지운 JS 를 냅니다(.ts 로 써도 Node 가 그대로 읽음).
    code = swcTransform(source, { filename, jsc: { parser: { syntax: 'typescript' }, target: 'es2022', experimental: { plugins: [[WASM, {}]] } } }).code;
    compiled = (source.match(/\bmatch\(/g) ?? []).length;
  } else if (babel) {
    const out = transformSync(source, {
      filename, babelrc: false, configFile: false,
      plugins: [[patty, { typeProvider: provider }]],
      parserOpts: { plugins: ['typescript'] },
    })!;
    code = out.code!;
    compiled = (out.metadata as { patty?: { compiled: number } }).patty?.compiled ?? 0;
  } else {
    const r = transform(filename, source, { typeProvider: () => provider });
    code = r?.code ?? source;
    compiled = r?.compiled ?? 0;
  }
  writeFileSync(join(dir, name.replace(/\.ts$/, '.patty.ts')), `// 생성 파일: bench/scripts/compile.ts 가 ${name} 을 patty(${useSwc ? 'swc' : babel ? 'babel' : 'oxc'})로 컴파일한 결과입니다.\n${code}\n`);
  console.log(`${name}: match ${compiled}개 컴파일`);
}
