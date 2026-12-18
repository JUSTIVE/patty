import { defineConfig } from 'vitest/config';

/** 기준: patty 없이 ts-pattern 런타임으로 돌립니다. */
export default defineConfig({
  test: {
    globals: true,
    include: ['upstream/tests/**/*.test.ts'],
    // 컴파일러 오류 문구만 확인하는 테스트(jest 설정·tsc 를 직접 씀)는 뺍니다.
    exclude: ['upstream/tests/type-error-messages.test.ts'],
  },
});
