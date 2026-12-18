import { match, P } from 'ts-pattern';
import { type Scenario, pick } from '../scenario.ts';

type Action =
  | { type: 'inc'; by: number }
  | { type: 'dec'; by: number }
  | { type: 'reset' }
  | { type: 'set'; value: number }
  | { type: 'mul'; factor: number }
  | { type: 'noop' }
  | { type: 'ping' };

interface In { state: number; action: Action }

export const reducer: Scenario<In, number> = {
  name: 'reducer',
  description: '판별 유니온 7종 + P.select/P.select(key)/P.union, .otherwise()',
  makeInputs: (rng, n) =>
    Array.from({ length: n }, () => {
      const state = Math.floor(rng() * 100);
      const kind = pick(rng, ['inc', 'dec', 'reset', 'set', 'mul', 'noop', 'ping', 'bad'] as const);
      const action: any =
        kind === 'inc' || kind === 'dec' ? { type: kind, by: Math.floor(rng() * 10) }
        : kind === 'set' ? (rng() < 0.2 ? { type: 'set' } : { type: 'set', value: 7 })
        : kind === 'mul' ? { type: 'mul', factor: 3 }
        : kind === 'bad' ? { type: 'unknown' }
        : { type: kind };
      return { state, action };
    }),
  skipVerify: ['hand'],
  variants: {
    tsp: ({ state, action }) =>
      match(action)
        .with({ type: 'inc', by: P.select() }, (by) => state + by)
        .with({ type: 'dec', by: P.select() }, (by) => state - by)
        .with({ type: 'reset' }, () => 0)
        .with({ type: 'set', value: P.select() }, (v) => v)
        .with({ type: 'mul', factor: P.select('f') }, ({ f }) => state * f)
        .with({ type: P.union('noop', 'ping') }, () => state)
        .otherwise(() => -1),

    // 가장 단순한 충실 변환: 조건만 펼치고 핸들러·선택 객체는 원래대로 만들어 넘깁니다.
    'iife-call': ({ state, action }) =>
      (() => {
        const $ = action as any;
        const $o = typeof $ === 'object' && $ !== null;
        if ($o && $.type === 'inc' && 'by' in $) return ((by: number) => state + by)($.by);
        if ($o && $.type === 'dec' && 'by' in $) return ((by: number) => state - by)($.by);
        if ($o && $.type === 'reset') return (() => 0)();
        if ($o && $.type === 'set' && 'value' in $) return ((v: number) => v)($.value);
        if ($o && $.type === 'mul' && 'factor' in $) return (({ f }: { f: number }) => state * f)({ f: $.factor });
        if ($o && ($.type === 'noop' || $.type === 'ping')) return (() => state)();
        return (() => -1)();
      })(),

    'iife-inline': ({ state, action }) =>
      (() => {
        const $ = action as any;
        const $o = typeof $ === 'object' && $ !== null;
        if ($o && $.type === 'inc' && 'by' in $) return state + $.by;
        if ($o && $.type === 'dec' && 'by' in $) return state - $.by;
        if ($o && $.type === 'reset') return 0;
        if ($o && $.type === 'set' && 'value' in $) return $.value;
        if ($o && $.type === 'mul' && 'factor' in $) return state * $.factor;
        if ($o && ($.type === 'noop' || $.type === 'ping')) return state;
        return -1;
      })(),

    ternary: ({ state, action }) => {
      const $ = action as any;
      return typeof $ !== 'object' || $ === null ? -1
        : $.type === 'inc' && 'by' in $ ? state + $.by
        : $.type === 'dec' && 'by' in $ ? state - $.by
        : $.type === 'reset' ? 0
        : $.type === 'set' && 'value' in $ ? $.value
        : $.type === 'mul' && 'factor' in $ ? state * $.factor
        : $.type === 'noop' || $.type === 'ping' ? state
        : -1;
    },

    stmt: ({ state, action }) => {
      const $ = action as any;
      if (typeof $ === 'object' && $ !== null) {
        if ($.type === 'inc' && 'by' in $) return state + $.by;
        if ($.type === 'dec' && 'by' in $) return state - $.by;
        if ($.type === 'reset') return 0;
        if ($.type === 'set' && 'value' in $) return $.value;
        if ($.type === 'mul' && 'factor' in $) return state * $.factor;
        if ($.type === 'noop' || $.type === 'ping') return state;
      }
      return -1;
    },

    // 판별 키를 한 번만 읽고 switch 로 가릅니다. 갈래 안의 실패는 다음 후보(여기서는 otherwise)로 넘어갑니다.
    tree: ({ state, action }) => {
      const $ = action as any;
      if (typeof $ === 'object' && $ !== null) {
        switch ($.type) {
          case 'inc': if ('by' in $) return state + $.by; break;
          case 'dec': if ('by' in $) return state - $.by; break;
          case 'reset': return 0;
          case 'set': if ('value' in $) return $.value; break;
          case 'mul': if ('factor' in $) return state * $.factor; break;
          case 'noop': case 'ping': return state;
        }
      }
      return -1;
    },

    // 'in' 검사를 버린 관용 코드입니다. {type:'set'} 에서 undefined 를 돌려 의미가 다릅니다.
    hand: ({ state, action }) => {
      switch (action.type) {
        case 'inc': return state + action.by;
        case 'dec': return state - action.by;
        case 'reset': return 0;
        case 'set': return action.value;
        case 'mul': return state * action.factor;
        case 'noop': case 'ping': return state;
        default: return -1;
      }
    },
  },
};
