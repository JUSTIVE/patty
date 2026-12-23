/**
 * 런타임 크기: 번들에 들어가는 코드를 esbuild 로 묶고(압축·트리 셰이킹) gzip -9 크기를 잽니다.
 * 결과는 results/size.json 에 씁니다.
 */
import { build } from 'esbuild';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';

const root = join(import.meta.dirname, '..');
const require_ = createRequire(join(root, 'package.json'));
const runtimeDir = join(root, '..', 'packages', 'runtime', 'src', 'index.js');
const tsPattern = dirname(require_.resolve('ts-pattern/package.json'));

const cases: [string, string][] = [
  ['@justive/patty-runtime 전부', "export * from '@justive/patty-runtime';"],
  ['@justive/patty-runtime matchPattern 만', "export { matchPattern } from '@justive/patty-runtime';"],
  ['ts-pattern NonExhaustiveError 만', "export { NonExhaustiveError } from 'ts-pattern';"],
  ['ts-pattern 전부', "export * from 'ts-pattern';"],
];
const rows = [];
for (const [label, entry] of cases) {
  const out = await build({
    stdin: { contents: entry, resolveDir: root, loader: 'js' },
    bundle: true, minify: true, format: 'esm', write: false, logLevel: 'silent',
    alias: { '@justive/patty-runtime': runtimeDir, 'ts-pattern': tsPattern },
  });
  const code = out.outputFiles[0]!.contents;
  rows.push({ label, minified: code.length, gzip: gzipSync(code, { level: 9 }).length });
  console.log(`${label.padEnd(34)} 압축 ${String(code.length).padStart(6)} B  gzip ${String(rows.at(-1)!.gzip).padStart(5)} B`);
}
const wasm = join(root, '..', 'packages', 'swc', 'target', 'wasm32-wasip1', 'release', 'patty_swc.wasm');
const wasmSize = existsSync(wasm) ? statSync(wasm).size : null;
if (wasmSize) console.log(`SWC 플러그인 Wasm ${(wasmSize / 1024 / 1024).toFixed(1)} MB`);
mkdirSync(join(root, 'results'), { recursive: true });
writeFileSync(join(root, 'results', 'size.json'), JSON.stringify({ rows, swcWasmBytes: wasmSize }, null, 2));
