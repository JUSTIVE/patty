/**
 * 프런트엔드(Babel·oxc)로 TS 소스를 컴파일해 실행 가능한 CJS 로 만드는 시험 도구입니다.
 * 기준(ts-pattern 런타임)은 patty 없이 타입만 지운 것입니다.
 */
import { transformSync } from '@babel/core';
import modulesCommonjs from '@babel/plugin-transform-modules-commonjs';
import presetTypescript from '@babel/preset-typescript';
import patty from '@justive/patty-babel';
import { transform as oxcTransform } from '@justive/patty-oxc';
import { createTypeProvider } from '@justive/patty-types';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

export type Frontend = 'babel' | 'oxc' | 'swc' | 'none';
export const FRONTENDS = ['babel', 'oxc', 'swc'] as const;

/** SWC 플러그인(Wasm)입니다. packages/swc 에서 `cargo build --release --target wasm32-wasip1` 로 만듭니다. */
export const SWC_WASM = join(import.meta.dirname, '..', '..', 'swc', 'target', 'wasm32-wasip1', 'release', 'patty_swc.wasm');


const require_ = createRequire(import.meta.url);
const swc = require_('@swc/core') as typeof import('@swc/core');
export const FILE = join(import.meta.dirname, '..', 'test', 'virtual', 'case.ts');

/** 소스를 프런트엔드로 바꾼 TS 출력입니다(타입 표기 남음). */
// 언어 서비스는 만들기가 비싸므로 하나를 두고 파일 내용만 바꿉니다(번들러 연결과 같은 방식).
const typeProvider = createTypeProvider({ files: { [FILE]: '' } });

/**
 * 프런트엔드로 바꾼 출력입니다. Babel·oxc 는 타입 표기가 남은 TS, SWC 는 타입을 지운 JS 입니다.
 * SWC 플러그인은 개수 보고를 돌려줄 길이 없어 compiled 가 -1 입니다.
 */
export function pattyOutput(frontend: Exclude<Frontend, 'none'>, source: string): { code: string; compiled: number; ignored: { line: number }[] } {
  if (frontend === 'swc') {
    if (!existsSync(SWC_WASM)) throw new Error(`SWC 플러그인이 없습니다: ${SWC_WASM} (pnpm build:swc)`);
    const out = swc.transformSync(source, {
      filename: FILE,
      jsc: { parser: { syntax: 'typescript' }, target: 'es2022', experimental: { plugins: [[SWC_WASM, {}]] } },
    });
    return { code: out.code, compiled: -1, ignored: [] };
  }
  typeProvider.setFile(FILE, source);
  if (frontend === 'oxc') {
    const r = oxcTransform(FILE, source, { typeProvider: () => typeProvider });
    return r ? { code: r.code, compiled: r.compiled, ignored: r.ignored } : { code: source, compiled: 0, ignored: [] };
  }
  const out = transformSync(source, {
    filename: FILE, babelrc: false, configFile: false,
    plugins: [[patty, { typeProvider }] as [typeof patty, object]],
    parserOpts: { plugins: ['typescript'] },
  })!;
  const report = (out.metadata as { patty?: { compiled: number; ignored: { line: number }[] } }).patty!;
  return { code: out.code!, ...report };
}

/** 프런트엔드로 컴파일한 뒤 타입을 지우고 CJS 로 바꾼 코드입니다. */
export function compile(frontend: Frontend, source: string): string {
  const ts = frontend === 'none' ? source : pattyOutput(frontend, source).code;
  return transformSync(ts, {
    filename: FILE, babelrc: false, configFile: false,
    plugins: [modulesCommonjs],
    presets: [presetTypescript],
  })!.code!;
}

export function load(code: string): Record<string, any> {
  const module = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', code)(require_, module, module.exports);
  return module.exports;
}

/** -0·NaN·undefined·bigint·함수·프로토타입·순환까지 구분하는 직렬화입니다. */
export function show(v: unknown): string {
  const seen = new WeakSet();
  return JSON.stringify(v, (_k, x) => {
    if (x === undefined) return '<undefined>';
    if (typeof x === 'number' && (Object.is(x, -0) || Number.isNaN(x))) return Object.is(x, -0) ? '<-0>' : '<NaN>';
    if (typeof x === 'bigint') return `${x}n`;
    if (typeof x === 'function') return `<fn ${Object.keys(x).join(',')}>`;
    if (x && typeof x === 'object') {
      if (seen.has(x)) return '<cycle>';
      seen.add(x);
      if (x instanceof Set) return { '<set>': [...x] };
      if (x instanceof Map) return { '<map>': [...x] };
      if (!Array.isArray(x) && Object.getPrototypeOf(x) !== Object.prototype) return { '<proto>': Object.getPrototypeOf(x), ...x };
    }
    return x;
  });
}

export function outcome(f: () => unknown): string {
  try {
    return 'ok ' + show(f());
  } catch (e: any) {
    return `throw ${e?.constructor?.name}: ${e?.message}`;
  }
}
