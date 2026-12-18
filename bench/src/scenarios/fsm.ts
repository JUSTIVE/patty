import { match, P } from 'ts-pattern';
import { type Scenario, pick } from '../scenario.ts';

type State =
  | { status: 'idle' }
  | { status: 'loading'; startTime: number }
  | { status: 'success'; data: string }
  | { status: 'error'; error: string };

type Event =
  | { type: 'fetch' }
  | { type: 'success'; data: string }
  | { type: 'error'; error: string }
  | { type: 'cancel' };

interface In { state: State; event: Event }

const isObj = (v: unknown): v is any => typeof v === 'object' && v !== null;

export const fsm: Scenario<In, State> = {
  name: 'fsm',
  description: 'README 상태 기계: match([state, event]) 튜플 + P.not/P.when/P.select/P._',
  makeInputs: (rng, n) =>
    Array.from({ length: n }, () => {
      const s = pick(rng, ['idle', 'loading', 'success', 'error'] as const);
      const state: State =
        s === 'loading' ? { status: 'loading', startTime: Math.floor(rng() * 2000) }
        : s === 'success' ? { status: 'success', data: 'ok' }
        : s === 'error' ? { status: 'error', error: 'boom' }
        : { status: 'idle' };
      const t = pick(rng, ['fetch', 'success', 'error', 'cancel'] as const);
      const event: Event =
        t === 'success' ? { type: 'success', data: 'payload' }
        : t === 'error' ? { type: 'error', error: 'fail' }
        : { type: t };
      return { state, event };
    }),
  skipVerify: ['hand'],
  variants: {
    tsp: ({ state, event }) =>
      match<[State, Event], State>([state, event])
        .with([{ status: 'loading' }, { type: 'success' }], ([, e]) => ({ status: 'success', data: e.data }))
        .with([{ status: 'loading' }, { type: 'error', error: P.select() }], (error) => ({ status: 'error', error }))
        .with([{ status: P.not('loading') }, { type: 'fetch' }], () => ({ status: 'loading', startTime: 0 }))
        .with(
          [{ status: 'loading', startTime: P.when((t) => t > 1000) }, { type: 'cancel' }],
          () => ({ status: 'idle' }),
        )
        .with(P._, () => state)
        .exhaustive(),

    // 튜플을 실제로 만들고, 핸들러에 튜플을 그대로 넘깁니다.
    'iife-call': ({ state, event }) =>
      (() => {
        const $ = [state, event] as const;
        const s = $[0] as any, e = $[1] as any;
        if (isObj(s) && s.status === 'loading' && isObj(e) && e.type === 'success')
          return (([, e]: any) => ({ status: 'success', data: e.data }))($) as State;
        if (isObj(s) && s.status === 'loading' && isObj(e) && e.type === 'error' && 'error' in e)
          return ((error: string) => ({ status: 'error', error }))(e.error) as State;
        if (isObj(s) && 'status' in s && s.status !== 'loading' && isObj(e) && e.type === 'fetch')
          return (() => ({ status: 'loading', startTime: 0 }))() as State;
        if (
          isObj(s) && s.status === 'loading' && 'startTime' in s && (((t: number) => t > 1000)(s.startTime)) &&
          isObj(e) && e.type === 'cancel'
        )
          return (() => ({ status: 'idle' }))() as State;
        return (() => state)();
      })(),

    // 튜플은 만들지 않고(스칼라 치환) 핸들러를 인라인합니다.
    'iife-inline': ({ state, event }) =>
      (() => {
        const s = state as any, e = event as any;
        if (isObj(s) && s.status === 'loading' && isObj(e) && e.type === 'success')
          return { status: 'success', data: e.data } as State;
        if (isObj(s) && s.status === 'loading' && isObj(e) && e.type === 'error' && 'error' in e)
          return { status: 'error', error: e.error } as State;
        if (isObj(s) && 'status' in s && s.status !== 'loading' && isObj(e) && e.type === 'fetch')
          return { status: 'loading', startTime: 0 } as State;
        if (isObj(s) && s.status === 'loading' && 'startTime' in s && s.startTime > 1000 && isObj(e) && e.type === 'cancel')
          return { status: 'idle' } as State;
        return state;
      })(),

    stmt: ({ state, event }) => {
      const s = state as any, e = event as any;
      if (isObj(s) && s.status === 'loading' && isObj(e) && e.type === 'success')
        return { status: 'success', data: e.data };
      if (isObj(s) && s.status === 'loading' && isObj(e) && e.type === 'error' && 'error' in e)
        return { status: 'error', error: e.error };
      if (isObj(s) && 'status' in s && s.status !== 'loading' && isObj(e) && e.type === 'fetch')
        return { status: 'loading', startTime: 0 };
      if (isObj(s) && s.status === 'loading' && 'startTime' in s && s.startTime > 1000 && isObj(e) && e.type === 'cancel')
        return { status: 'idle' };
      return state;
    },

    // 공통 검사를 묶습니다. 술어(t > 1000)는 순수하다고 증명되므로 e.type 검사 뒤로 옮겨도 됩니다.
    tree: ({ state, event }) => {
      const s = state as any, e = event as any;
      if (isObj(s)) {
        const st = s.status;
        if (st === 'loading') {
          if (isObj(e)) {
            switch (e.type) {
              case 'success': return { status: 'success', data: e.data };
              case 'error': if ('error' in e) return { status: 'error', error: e.error }; break;
              case 'cancel': if ('startTime' in s && s.startTime > 1000) return { status: 'idle' }; break;
            }
          }
        } else if ('status' in s && isObj(e) && e.type === 'fetch') {
          return { status: 'loading', startTime: 0 };
        }
      }
      return state;
    },

    hand: ({ state, event }) => {
      if (state.status === 'loading') {
        switch (event.type) {
          case 'success': return { status: 'success', data: event.data };
          case 'error': return { status: 'error', error: event.error };
          case 'cancel': return state.startTime > 1000 ? { status: 'idle' } : state;
          default: return state;
        }
      }
      return event.type === 'fetch' ? { status: 'loading', startTime: 0 } : state;
    },
  },
};
