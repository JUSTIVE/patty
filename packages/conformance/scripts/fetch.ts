/**
 * ts-pattern 5.9.2 저장소의 테스트를 upstream/ 에 받아 둡니다(커밋하지 않음).
 * 테스트의 런타임 import `../src` 를 설치된 `ts-pattern` 패키지로 바꿔, patty 가 인식하게 합니다.
 * 타입 전용 import(`../src/types/...`)와 내부 심볼은 받은 소스를 그대로 가리킵니다.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const TAG = 'v5.9.2';
const root = join(import.meta.dirname, '..', 'upstream');
if (existsSync(root)) rmSync(root, { recursive: true });
execFileSync('git', ['clone', '-q', '--depth', '1', '--branch', TAG, 'https://github.com/gvergnaud/ts-pattern.git', root], { stdio: 'inherit' });
const tests = join(root, 'tests');
let n = 0;
for (const f of readdirSync(tests).filter((f) => f.endsWith('.test.ts'))) {
  const p = join(tests, f);
  const src = readFileSync(p, 'utf8');
  writeFileSync(p, src.replace(/from '\.\.\/src'/g, "from 'ts-pattern'"));
  n++;
}
console.log(`ts-pattern ${TAG} 테스트 ${n}개를 받았습니다: ${tests}`);
