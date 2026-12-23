/**
 * @justive/patty-unplugin — Vite·Rollup·Rolldown·esbuild·webpack·Rspack 에 patty 를 붙입니다.
 *
 * TypeScript 타입 표기를 지우기 전에 돌아야 하므로 enforce: 'pre' 입니다.
 * 기본 프런트엔드는 oxc 이고, `frontend: 'babel'` 로 Babel 을 고를 수 있습니다.
 * 빌드가 끝나면 컴파일한 match 수와 `// patty-ignore` 로 건너뛴 위치를 한 번 출력합니다.
 */
import { transformSync } from '@babel/core';
import pattyBabel, { type PattyFileReport } from '@justive/patty-babel';
import type { Loc } from '@justive/patty-core';
import { transform as oxcTransform } from '@justive/patty-oxc';
import { createTypeProvider, type TypeProvider } from '@justive/patty-types';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createUnplugin } from 'unplugin';

export interface PattyOptions {
  /** 소스를 읽을 프런트엔드입니다. 기본 'oxc'. */
  frontend?: 'oxc' | 'babel';
  /** tsconfig.json 경로입니다. 없으면 파일마다 위로 찾습니다. 동적 패턴을 풀 때만 씁니다. */
  tsconfig?: string;
  /** 바꿀 파일입니다. 기본: node_modules 밖의 .js·.jsx·.ts·.tsx·.mjs·.mts·.cjs·.cts */
  include?: (id: string) => boolean;
  /** 빌드 끝 요약을 끕니다. */
  quiet?: boolean;
  /** 요약을 받을 곳입니다(기본 console.log). */
  log?: (line: string) => void;
}

const SCRIPT = /\.[cm]?[jt]sx?$/;

export const unpluginPatty = createUnplugin((options: PattyOptions = {}) => {
  const providers = new Map<string, TypeProvider>();
  const providerFor = (id: string) => {
    const tsconfig = options.tsconfig ? resolve(options.tsconfig) : findTsconfig(id);
    let p = providers.get(tsconfig);
    if (!p) providers.set(tsconfig, (p = createTypeProvider({ tsconfig })));
    return p;
  };
  let compiled = 0;
  let ignored: Loc[] = [];
  let runtime: Loc[] = [];
  const log = options.log ?? ((line: string) => console.log(line));

  return {
    name: 'patty',
    enforce: 'pre',
    buildStart() {
      compiled = 0;
      ignored = [];
      runtime = [];
    },
    transformInclude(id) {
      const file = id.split('?')[0]!;
      return options.include ? options.include(file) : SCRIPT.test(file) && !file.includes('/node_modules/');
    },
    transform(code, id) {
      if (!/['"]ts-pattern['"]/.test(code)) return null;
      const file = id.split('?')[0]!;
      if (options.frontend === 'babel') {
        const out = transformSync(code, {
          filename: file, babelrc: false, configFile: false, sourceMaps: true,
          plugins: [[pattyBabel, { typeProvider: providerFor(file) }]],
          parserOpts: { plugins: [...(/\.[cm]?tsx?$/.test(file) ? ['typescript' as const] : []), ...(/x$/.test(file) ? ['jsx' as const] : [])] },
        });
        const report = (out?.metadata as { patty?: PattyFileReport } | undefined)?.patty;
        if (!out?.code || !report || (report.compiled === 0 && report.ignored.length === 0)) return null;
        compiled += report.compiled;
        ignored.push(...report.ignored);
        runtime.push(...report.runtime);
        return { code: out.code, map: out.map as never };
      }
      const r = oxcTransform(file, code, { typeProvider: () => providerFor(file), sourceMap: true });
      if (!r) return null;
      compiled += r.compiled;
      ignored.push(...r.ignored);
      runtime.push(...r.runtime);
      return { code: r.code, map: r.map as never };
    },
    buildEnd() {
      if (options.quiet || (compiled === 0 && ignored.length === 0)) return;
      const parts = [`match ${compiled}개 컴파일`];
      if (runtime.length) parts.push(`런타임 패턴 ${runtime.length}곳(@justive/patty-runtime)`);
      if (ignored.length) parts.push(`${ignored.length}개 건너뜀(patty-ignore)`);
      log(`patty: ${parts.join(', ')}`);
      for (const l of runtime) log(`  런타임 ${l.file}:${l.line}:${l.column}`);
      for (const l of ignored) log(`  건너뜀 ${l.file}:${l.line}:${l.column}`);
    },
  };
});

function findTsconfig(file: string): string {
  let dir = dirname(resolve(file));
  for (;;) {
    const candidate = join(dir, 'tsconfig.json');
    if (existsSync(candidate)) return candidate;
    const up = dirname(dir);
    if (up === dir) return join(process.cwd(), 'tsconfig.json');
    dir = up;
  }
}

export default unpluginPatty;
