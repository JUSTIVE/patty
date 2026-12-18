/**
 * ts-pattern 5.9.2 저장소의 테스트를 upstream/ 에 받아 둡니다(커밋하지 않음). 고정한 커밋 해시만 받습니다.
 * 테스트의 런타임 import `../src` 를 설치된 `ts-pattern` 패키지로 바꿔, patty 가 인식하게 합니다.
 * 타입 전용 import(`../src/types/...`)와 내부 심볼은 받은 소스를 그대로 가리킵니다.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const TAG = 'v5.9.2';
/**
 * TAG 가 가리키는 커밋입니다. 이 해시의 커밋만 받아 실행합니다(태그가 옮겨져도 다른 코드를 실행하지 않게).
 * 확인: git ls-remote 의 refs/tags/v5.9.2^{} 와 GitHub API(commits/v5.9.2) 가 같은 값(2026-12-19).
 */
const COMMIT = 'f11be73acb18e1d653d4f252e7d75981d873a2e6';
const root = join(import.meta.dirname, '..', 'upstream');
if (existsSync(root)) rmSync(root, { recursive: true });
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
mkdirSync(root);
git('init', '-q');
git('fetch', '-q', '--depth', '1', '--no-recurse-submodules', 'https://github.com/gvergnaud/ts-pattern.git', COMMIT);
git('-c', 'advice.detachedHead=false', 'checkout', '-q', 'FETCH_HEAD');
const head = git('rev-parse', 'HEAD');
if (head !== COMMIT) {
  rmSync(root, { recursive: true });
  throw new Error(`받은 커밋 ${head} 이 고정한 커밋 ${COMMIT} 과 달라 지웠습니다. 실행하지 않습니다.`);
}
const tests = join(root, 'tests');
let n = 0;
for (const f of readdirSync(tests).filter((f) => f.endsWith('.test.ts'))) {
  const p = join(tests, f);
  const src = readFileSync(p, 'utf8');
  writeFileSync(p, src.replace(/from '\.\.\/src'/g, "from 'ts-pattern'"));
  n++;
}
console.log(`ts-pattern ${TAG}(${COMMIT.slice(0, 7)}) 테스트 ${n}개를 받았습니다: ${tests}`);
