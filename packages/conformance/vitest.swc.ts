import { transformSync } from '@swc/core';
import { join } from 'node:path';
import { defineConfig, type Plugin } from 'vitest/config';

/** SWC 플러그인(Wasm)으로 테스트 파일을 먼저 바꿉니다(타입 정보 없이 돌아가는 경로). */
const WASM = join(import.meta.dirname, '..', 'swc', 'target', 'wasm32-wasip1', 'release', 'patty_swc.wasm');
const pattySwc: Plugin = {
  name: 'patty-swc',
  enforce: 'pre',
  transform(code, id) {
    if (!id.endsWith('.ts') || !/['"]ts-pattern['"]/.test(code)) return null;
    const out = transformSync(code, {
      filename: id,
      sourceMaps: true,
      jsc: { parser: { syntax: 'typescript' }, target: 'es2022', experimental: { plugins: [[WASM, {}]] } },
    });
    return { code: out.code, map: out.map };
  },
};

export default defineConfig({
  plugins: [pattySwc],
  test: {
    globals: true,
    include: ['upstream/tests/**/*.test.ts'],
    exclude: ['upstream/tests/type-error-messages.test.ts'],
  },
});
