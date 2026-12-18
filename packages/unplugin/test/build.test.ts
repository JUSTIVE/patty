/**
 * 실제 번들러로 fixture 를 빌드해 patty 를 붙인 결과와 붙이지 않은 결과를 같은 입력으로 비교합니다.
 */
import * as esbuild from 'esbuild';
import { join } from 'node:path';
import { build as viteBuild } from 'vite';
import { describe, expect, it } from 'vitest';
import pattyEsbuild from '../src/esbuild.ts';
import pattyVite from '../src/vite.ts';

const root = join(import.meta.dirname, 'fixture');
const entry = join(root, 'src', 'main.ts');

async function viteBundle(plugins: unknown[]): Promise<string> {
  const out = (await viteBuild({
    root, logLevel: 'silent', configFile: false,
    plugins: plugins as never,
    build: { write: false, minify: false, lib: { entry, formats: ['es'], fileName: 'main' } },
  })) as { output: { type: string; code?: string }[] }[] | { output: { type: string; code?: string }[] };
  const result = Array.isArray(out) ? out[0]! : out;
  return result.output.find((o) => o.type === 'chunk')!.code!;
}

async function esbuildBundle(plugins: esbuild.Plugin[]): Promise<string> {
  const out = await esbuild.build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, plugins, logLevel: 'silent' });
  return out.outputFiles[0]!.text;
}

const importCode = (code: string) => import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);

const SHAPES = [{ kind: 'circle', r: 2 }, { kind: 'square', side: 3 }, { kind: 'other' }, { kind: 'circle' }];

async function compare(ours: Record<string, any>, ref: Record<string, any>) {
  for (const s of SHAPES) {
    expect(ours.area(s)).toBe(ref.area(s));
    expect(ours.label(s)).toBe(ref.label(s));
  }
  for (const x of ['abc', 1, null]) expect(ours.legacy(x)).toBe(ref.legacy(x));
  expect(ours.strict('a')).toBe(1);
  expect(() => ours.strict('z')).toThrow(/no pattern matches value "z"/);
}

describe.each(['oxc', 'babel'] as const)('%s 프런트엔드', (frontend) => {
  it('Vite 빌드', async () => {
    const lines: string[] = [];
    const code = await viteBundle([pattyVite({ frontend, log: (l) => lines.push(l) })]);
    const ref = await viteBundle([]);
    // area·label·strict 는 풀리고, patty-ignore 를 단 legacy 만 남습니다.
    expect(code.match(/\.with\(/g)?.length).toBe(1);
    await compare(await importCode(code), await importCode(ref));
    expect(lines[0]).toBe('patty: match 3개 컴파일, 1개 건너뜀(patty-ignore)');
    expect(lines[1]).toMatch(/^  건너뜀 .*main\.ts:18:\d+$/);
  });

  it('esbuild 빌드', async () => {
    const lines: string[] = [];
    const code = await esbuildBundle([pattyEsbuild({ frontend, log: (l) => lines.push(l) })]);
    const ref = await esbuildBundle([]);
    expect(code.match(/\.with\(/g)?.length).toBe(1);
    await compare(await importCode(code), await importCode(ref));
    expect(lines[0]).toBe('patty: match 3개 컴파일, 1개 건너뜀(patty-ignore)');
  });
});
