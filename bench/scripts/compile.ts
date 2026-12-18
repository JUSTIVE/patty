/**
 * 시나리오 파일을 patty 로 컴파일해 `<이름>.patty.ts` 로 씁니다. 타입 표기는 그대로 둡니다.
 * run.ts 는 컴파일된 파일의 tsp 변형을 `patty` 변형으로 더해 잽니다.
 */
import { transformSync } from '@babel/core';
import patty from '@patty/babel';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, '..', 'src', 'scenarios');
for (const name of readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.patty.ts'))) {
  const filename = join(dir, name);
  const out = transformSync(readFileSync(filename, 'utf8'), {
    filename, babelrc: false, configFile: false,
    plugins: [[patty, {}]],
    parserOpts: { plugins: ['typescript'] },
  })!;
  const report = (out.metadata as { patty?: { compiled: number } }).patty;
  writeFileSync(join(dir, name.replace(/\.ts$/, '.patty.ts')), `// 생성 파일: bench/scripts/compile.ts 가 ${name} 을 patty 로 컴파일한 결과입니다.\n${out.code}\n`);
  console.log(`${name}: match ${report?.compiled ?? 0}개 컴파일`);
}
