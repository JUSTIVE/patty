import { defineConfig } from 'vitest/config';
import patty from '@justive/patty-unplugin/vite';

/** patty 로 컴파일한 뒤 같은 테스트를 돌립니다. FRONTEND=babel 이면 Babel 프런트엔드를 씁니다. */
export default defineConfig({
  plugins: [patty({ frontend: process.env.FRONTEND === 'babel' ? 'babel' : 'oxc', tsconfig: 'upstream/tests/tsconfig.json', quiet: true })],
  test: {
    globals: true,
    include: ['upstream/tests/**/*.test.ts'],
    exclude: ['upstream/tests/type-error-messages.test.ts'],
  },
});
