/**
 * 엄격 모드에서 풀지 못하는 match 를 찾아, 그 문장 앞에 `// patty-ignore` 를 붙입니다(그 곳만 런타임 ts-pattern).
 * 그래야 나머지 테스트로 의미가 같은지 잴 수 있습니다. 붙인 곳과 이유는 upstream/ignored.json 에 남깁니다.
 */
import { transform } from '@justive/patty-oxc';
import { createTypeProvider } from '@justive/patty-types';
import { parseSync } from 'oxc-parser';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const tests = join(import.meta.dirname, '..', 'upstream', 'tests');
const provider = createTypeProvider({ tsconfig: join(tests, 'tsconfig.json') });
const ignored: { file: string; line: number; reason: string }[] = [];

for (const name of readdirSync(tests).filter((f) => f.endsWith('.test.ts'))) {
  const file = join(tests, name);
  for (let round = 0; round < 50; round++) {
    const code = readFileSync(file, 'utf8');
    try {
      transform(file, code, { typeProvider: () => provider });
      break;
    } catch (e) {
      const m = /:(\d+):(\d+) \[patty\] (PATTY\d+ [^\n]*)/.exec(String((e as Error).message));
      if (!m) throw e;
      const line = Number(m[1]);
      const offset = code.split('\n').slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0) + Number(m[2]) - 1;
      const at = statementStart(code, file, offset);
      const lineStart = code.lastIndexOf('\n', at - 1) + 1;
      const indent = /^\s*/.exec(code.slice(lineStart))![0];
      writeFileSync(file, `${code.slice(0, at)}// patty-ignore\n${indent}${code.slice(at)}`);
      ignored.push({ file: name, line, reason: m[3]! });
    }
  }
}
writeFileSync(join(tests, '..', 'ignored.json'), JSON.stringify(ignored, null, 2));
console.log(`patty-ignore 를 ${ignored.length}곳에 붙였습니다.`);
for (const i of ignored) console.log(`  ${i.file}:${i.line} ${i.reason.slice(0, 80)}`);

/** offset 을 품는 가장 안쪽 문장의 시작입니다. */
function statementStart(code: string, file: string, offset: number): number {
  const { program } = parseSync(file, code);
  let best = 0;
  const visit = (n: any) => {
    if (!n || typeof n.type !== 'string') return;
    if (n.start <= offset && offset < n.end && /(Statement|Declaration)$/.test(n.type) && n.type !== 'BlockStatement' && !n.type.startsWith('TS')) best = n.start;
    for (const k in n) {
      const v = n[k];
      if (Array.isArray(v)) v.forEach(visit);
      else if (v && typeof v.type === 'string') visit(v);
    }
  };
  visit(program);
  return best;
}
