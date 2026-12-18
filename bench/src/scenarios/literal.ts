import { match, NonExhaustiveError } from 'ts-pattern';
import { type Scenario, pick } from '../scenario.ts';

type Color = 'red' | 'green' | 'blue' | 'yellow' | 'purple' | 'orange' | 'cyan' | 'black';
const COLORS: Color[] = ['red', 'green', 'blue', 'yellow', 'purple', 'orange', 'cyan', 'black'];

export const literal: Scenario<Color, number> = {
  name: 'literal',
  description: '문자열 리터럴 8개 → 숫자, .exhaustive()',
  makeInputs: (rng, n) => Array.from({ length: n }, () => pick(rng, COLORS)),
  variants: {
    tsp: (c) =>
      match(c)
        .with('red', () => 0xff0000)
        .with('green', () => 0x00ff00)
        .with('blue', () => 0x0000ff)
        .with('yellow', () => 0xffff00)
        .with('purple', () => 0x800080)
        .with('orange', () => 0xffa500)
        .with('cyan', () => 0x00ffff)
        .with('black', () => 0x000000)
        .exhaustive(),

    'iife-call': (c) =>
      (() => {
        const $ = c;
        if ($ === 'red') return (() => 0xff0000)();
        if ($ === 'green') return (() => 0x00ff00)();
        if ($ === 'blue') return (() => 0x0000ff)();
        if ($ === 'yellow') return (() => 0xffff00)();
        if ($ === 'purple') return (() => 0x800080)();
        if ($ === 'orange') return (() => 0xffa500)();
        if ($ === 'cyan') return (() => 0x00ffff)();
        if ($ === 'black') return (() => 0x000000)();
        throw new NonExhaustiveError($);
      })(),

    'iife-inline': (c) =>
      (() => {
        const $ = c;
        if ($ === 'red') return 0xff0000;
        if ($ === 'green') return 0x00ff00;
        if ($ === 'blue') return 0x0000ff;
        if ($ === 'yellow') return 0xffff00;
        if ($ === 'purple') return 0x800080;
        if ($ === 'orange') return 0xffa500;
        if ($ === 'cyan') return 0x00ffff;
        if ($ === 'black') return 0x000000;
        throw new NonExhaustiveError($);
      })(),

    ternary: (c) =>
      c === 'red' ? 0xff0000
      : c === 'green' ? 0x00ff00
      : c === 'blue' ? 0x0000ff
      : c === 'yellow' ? 0xffff00
      : c === 'purple' ? 0x800080
      : c === 'orange' ? 0xffa500
      : c === 'cyan' ? 0x00ffff
      : c === 'black' ? 0x000000
      : $throw(c),

    stmt: (c) => {
      if (c === 'red') return 0xff0000;
      if (c === 'green') return 0x00ff00;
      if (c === 'blue') return 0x0000ff;
      if (c === 'yellow') return 0xffff00;
      if (c === 'purple') return 0x800080;
      if (c === 'orange') return 0xffa500;
      if (c === 'cyan') return 0x00ffff;
      if (c === 'black') return 0x000000;
      throw new NonExhaustiveError(c);
    },

    // 리터럴만 있는 match 는 switch 로 바꿀 수 있습니다(문자열 리터럴이면 === 와 Object.is 가 같습니다).
    tree: (c) => {
      switch (c) {
        case 'red': return 0xff0000;
        case 'green': return 0x00ff00;
        case 'blue': return 0x0000ff;
        case 'yellow': return 0xffff00;
        case 'purple': return 0x800080;
        case 'orange': return 0xffa500;
        case 'cyan': return 0x00ffff;
        case 'black': return 0x000000;
      }
      throw new NonExhaustiveError(c);
    },

    // 사람이라면 표 조회를 씁니다.
    hand: (c) => TABLE[c],
  },
};

const TABLE: Record<Color, number> = {
  red: 0xff0000, green: 0x00ff00, blue: 0x0000ff, yellow: 0xffff00,
  purple: 0x800080, orange: 0xffa500, cyan: 0x00ffff, black: 0x000000,
};

function $throw(v: unknown): never {
  throw new NonExhaustiveError(v);
}
