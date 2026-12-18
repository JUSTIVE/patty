import { match, P } from 'ts-pattern';
import { type Scenario, pick } from '../scenario.ts';

interface User {
  name: string | null;
  age: number;
  role: 'admin' | 'user' | 'guest';
  tags?: string[];
}

const isObj = (v: unknown): v is any => typeof v === 'object' && v !== null;

function allStrings(xs: unknown[]): boolean {
  for (let i = 0; i < xs.length; i++) if (typeof xs[i] !== 'string') return false;
  return true;
}

export const guards: Scenario<User, string> = {
  name: 'guards',
  description: '구조 + P.number.gte / P.nullish / P.when / P.string.startsWith / P.array(P.string) / P.not',
  makeInputs: (rng, n) =>
    Array.from({ length: n }, () => {
      const user: User = {
        name: rng() < 0.15 ? null : pick(rng, ['Alice', 'Bob', 'Ann', 'Carl', 'Avery']),
        age: Math.floor(rng() * 60),
        role: pick(rng, ['admin', 'user', 'guest'] as const),
      };
      if (rng() < 0.6) user.tags = rng() < 0.9 ? ['a', 'b', 'c'] : ['a', 1 as any];
      return user;
    }),
  variants: {
    tsp: (u) =>
      match(u)
        .with({ role: 'admin', age: P.number.gte(18) }, (u) => 'admin:' + u.name)
        .with({ name: P.nullish }, () => 'anon')
        .with({ role: P.union('user', 'guest'), age: P.when((a) => a < 13) }, () => 'child')
        .with({ name: P.string.startsWith('A'), tags: P.array(P.string) }, (u) => 'A' + u.tags.length)
        .with({ role: P.not('guest') }, () => 'member')
        .otherwise(() => 'guest'),

    'iife-call': (u) =>
      (() => {
        const $ = u as any;
        if (isObj($) && $.role === 'admin' && typeof $.age === 'number' && $.age >= 18)
          return ((u: any) => 'admin:' + u.name)($);
        if (isObj($) && 'name' in $ && $.name == null) return (() => 'anon')();
        if (isObj($) && ($.role === 'user' || $.role === 'guest') && 'age' in $ && Boolean(((a: number) => a < 13)($.age)))
          return (() => 'child')();
        if (isObj($) && typeof $.name === 'string' && $.name.startsWith('A') && Array.isArray($.tags) && allStrings($.tags))
          return ((u: any) => 'A' + u.tags.length)($);
        if (isObj($) && 'role' in $ && $.role !== 'guest') return (() => 'member')();
        return (() => 'guest')();
      })(),

    'iife-inline': (u) =>
      (() => {
        const $ = u as any;
        if (isObj($) && $.role === 'admin' && typeof $.age === 'number' && $.age >= 18) return 'admin:' + $.name;
        if (isObj($) && 'name' in $ && $.name == null) return 'anon';
        if (isObj($) && ($.role === 'user' || $.role === 'guest') && 'age' in $ && $.age < 13) return 'child';
        if (isObj($) && typeof $.name === 'string' && $.name.startsWith('A') && Array.isArray($.tags) && allStrings($.tags))
          return 'A' + $.tags.length;
        if (isObj($) && 'role' in $ && $.role !== 'guest') return 'member';
        return 'guest';
      })(),

    stmt: (u) => {
      const $ = u as any;
      if (isObj($)) {
        if ($.role === 'admin' && typeof $.age === 'number' && $.age >= 18) return 'admin:' + $.name;
        if ('name' in $ && $.name == null) return 'anon';
        if (($.role === 'user' || $.role === 'guest') && 'age' in $ && $.age < 13) return 'child';
        if (typeof $.name === 'string' && $.name.startsWith('A') && Array.isArray($.tags) && allStrings($.tags))
          return 'A' + $.tags.length;
        if ('role' in $ && $.role !== 'guest') return 'member';
      }
      return 'guest';
    },

    // 같은 속성은 한 번만 읽고(순수 읽기 가정), 배열 검사는 루프를 인라인합니다.
    tree: (u) => {
      const $ = u as any;
      if (isObj($)) {
        const role = $.role, age = $.age, name = $.name;
        if (role === 'admin' && typeof age === 'number' && age >= 18) return 'admin:' + name;
        if (name == null && 'name' in $) return 'anon';
        if ((role === 'user' || role === 'guest') && 'age' in $ && age < 13) return 'child';
        if (typeof name === 'string' && name.startsWith('A')) {
          const tags = $.tags;
          if (Array.isArray(tags)) {
            let ok = true;
            for (let i = 0; i < tags.length; i++) if (typeof tags[i] !== 'string') { ok = false; break; }
            if (ok) return 'A' + tags.length;
          }
        }
        if (role !== 'guest' && 'role' in $) return 'member';
      }
      return 'guest';
    },

    hand: (u) => {
      if (u.role === 'admin' && u.age >= 18) return 'admin:' + u.name;
      if (u.name == null) return 'anon';
      if (u.role !== 'admin' && u.age < 13) return 'child';
      if (u.name.startsWith('A') && u.tags && u.tags.every((t) => typeof t === 'string')) return 'A' + u.tags.length;
      return u.role !== 'guest' ? 'member' : 'guest';
    },
  },
};
