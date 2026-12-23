/**
 * 같은 TS 소스를 patty 로 컴파일한 것과 그대로(ts-pattern 런타임) 둔 것을 각각 CJS 로 바꿔 실행합니다.
 */
import { transformSync } from '@babel/core';
import presetTypescript from '@babel/preset-typescript';
import modulesCommonjs from '@babel/plugin-transform-modules-commonjs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createTypeProvider } from '@justive/patty-types';
import patty, { type PattyFileReport } from '../src/index.ts';

const require_ = createRequire(import.meta.url);
export const FILE = join(import.meta.dirname, 'virtual', 'case.ts');

export function compile(source: string, withPatty = true): { code: string; report?: PattyFileReport } {
  const typeProvider = createTypeProvider({ files: { [FILE]: source } });
  const out = transformSync(source, {
    filename: FILE,
    babelrc: false,
    configFile: false,
    plugins: [...(withPatty ? [[patty, { typeProvider }] as [typeof patty, object]] : []), modulesCommonjs],
    presets: [[presetTypescript, { onlyRemoveTypeImports: false }]],
  });
  return { code: out!.code!, report: (out!.metadata as { patty?: PattyFileReport }).patty };
}

/** 소스만 patty 로 바꾼 TS 결과(사람이 읽을 출력)입니다. */
export function pattyOnly(source: string): string {
  const typeProvider = createTypeProvider({ files: { [FILE]: source } });
  return transformSync(source, {
    filename: FILE, babelrc: false, configFile: false,
    plugins: [[patty, { typeProvider }]],
    parserOpts: { plugins: ['typescript'] },
  })!.code!;
}

export function load(code: string): Record<string, any> {
  const module = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', code)(require_, module, module.exports);
  return module.exports;
}

export function show(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    x === undefined ? '<undefined>' : Object.is(x, -0) ? '<-0>' : typeof x === 'number' && Number.isNaN(x) ? '<NaN>' : typeof x === 'bigint' ? `${x}n` : x,
  );
}

export function outcome(f: () => unknown): string {
  try {
    return 'ok ' + show(f());
  } catch (e: any) {
    return `throw ${e?.constructor?.name}: ${e?.message}`;
  }
}
