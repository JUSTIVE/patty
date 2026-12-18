/**
 * 엔진별 출력 전략 실험(임시). 현재 patty 출력과 그 변형을 같은 입력으로 잽니다.
 * node src/exp/engine.ts <시나리오>, bun src/exp/engine.ts <시나리오>
 */
import { bench, run, summary } from 'mitata';
import { seeded } from '../scenario.ts';
import { fsm } from '../scenarios/fsm.ts';
import { guards } from '../scenarios/guards.ts';
import { reducer } from '../scenarios/reducer.ts';
import { literal } from '../scenarios/literal.ts';
// 생성 파일(.patty.ts)은 타입 검사에서 빼므로 동적 import 로 읽습니다(scripts/compile.ts 가 먼저 만들어야 함).
const compiledOf = async (n: string) => (await import(`../scenarios/${n}.patty.ts`))[n] as { variants: Record<string, (x: any) => any> };
const reducerCompiled = await compiledOf('reducer');
const literalCompiled = await compiledOf('literal');
const fsmCompiled = await compiledOf('fsm');
const guardsCompiled = await compiledOf('guards');

const N = 1024;
const sink: unknown[] = new Array(N);
const isObj = (v: unknown): v is any => typeof v === 'object' && v !== null;
const _fnT = (t: number) => t > 1000;
const _fnA = (a: number) => a < 13;
function everyStr(c: any[]) {
  for (let i = 0, n = c.length; i < n; i++) {
    if (!(i in c)) continue;
    if (typeof c[i] !== 'string') return false;
  }
  return true;
}

const V: Record<string, Record<string, (x: any) => any>> = {
  fsm: {
    patty: ({ state, event }) => {
      const _in = state, _in2 = event; let _v;
      if (typeof _in === 'object' && _in !== null) {
        if (_in.status === 'loading') {
          if (typeof _in2 === 'object' && _in2 !== null) {
            if (_in2.type === 'success') { let e = _in2; return { status: 'success', data: e.data }; }
            if (_in2.type === 'error' && 'error' in _in2) { let error = _in2.error; return { status: 'error', error }; }
          }
        }
        if ('status' in _in && (_v = _in.status, !(_v === 'loading')) && typeof _in2 === 'object' && _in2 !== null && _in2.type === 'fetch') return { status: 'loading', startTime: 0 };
        if (_in.status === 'loading' && 'startTime' in _in && _fnT(_in.startTime) && typeof _in2 === 'object' && _in2 !== null && _in2.type === 'cancel') return { status: 'idle' };
      }
      return state;
    },
    iife: ({ state, event }) => (() => {
      const _in = state, _in2 = event; let _v;
      if (typeof _in === 'object' && _in !== null) {
        if (_in.status === 'loading') {
          if (typeof _in2 === 'object' && _in2 !== null) {
            if (_in2.type === 'success') { let e = _in2; return { status: 'success', data: e.data }; }
            if (_in2.type === 'error' && 'error' in _in2) { let error = _in2.error; return { status: 'error', error }; }
          }
        }
        if ('status' in _in && (_v = _in.status, !(_v === 'loading')) && typeof _in2 === 'object' && _in2 !== null && _in2.type === 'fetch') return { status: 'loading', startTime: 0 };
        if (_in.status === 'loading' && 'startTime' in _in && _fnT(_in.startTime) && typeof _in2 === 'object' && _in2 !== null && _in2.type === 'cancel') return { status: 'idle' };
      }
      return state;
    })(),
    inlinePred: ({ state, event }) => {
      const _in = state, _in2 = event; let _v, _t;
      if (typeof _in === 'object' && _in !== null) {
        if (_in.status === 'loading') {
          if (typeof _in2 === 'object' && _in2 !== null) {
            if (_in2.type === 'success') { let e = _in2; return { status: 'success', data: e.data }; }
            if (_in2.type === 'error' && 'error' in _in2) { let error = _in2.error; return { status: 'error', error }; }
          }
        }
        if ('status' in _in && (_v = _in.status, !(_v === 'loading')) && typeof _in2 === 'object' && _in2 !== null && _in2.type === 'fetch') return { status: 'loading', startTime: 0 };
        if (_in.status === 'loading' && 'startTime' in _in && (_t = _in.startTime, _t > 1000) && typeof _in2 === 'object' && _in2 !== null && _in2.type === 'cancel') return { status: 'idle' };
      }
      return state;
    },
    outlined: (x) => fsmBody(x.state, x.event),
    compiled: fsmCompiled.variants.tsp!,
  },
  reducer: {
    patty: ({ state, action }) => {
      const _in = action; let _v;
      if (typeof _in === 'object' && _in !== null) {
        if (_in.type === 'inc' && 'by' in _in) { let by = _in.by; return state + by; }
        if (_in.type === 'dec' && 'by' in _in) { let by = _in.by; return state - by; }
        if (_in.type === 'reset') return 0;
        if (_in.type === 'set' && 'value' in _in) { let v = _in.value; return v; }
        if (_in.type === 'mul' && 'factor' in _in) { let f = _in.factor; return state * f; }
        if ((_v = _in.type, _v === 'noop' || _v === 'ping')) return state;
      }
      return -1;
    },
    switch: ({ state, action }) => {
      const _in = action;
      if (typeof _in === 'object' && _in !== null) {
        switch (_in.type) {
          case 'inc': if ('by' in _in) { let by = _in.by; return state + by; } break;
          case 'dec': if ('by' in _in) { let by = _in.by; return state - by; } break;
          case 'reset': return 0;
          case 'set': if ('value' in _in) { let v = _in.value; return v; } break;
          case 'mul': if ('factor' in _in) { let f = _in.factor; return state * f; } break;
          case 'noop': case 'ping': return state;
        }
      }
      return -1;
    },
    treeScenario: (x) => reducer.variants.tree!(x),
    // 지금 컴파일 출력 그대로(감싸는 호출 없이): 합집합 갈래가 switch 밖에 있음
    swOut: ({ state, action }) => {
      const _in = action; let _v;
      if (typeof _in === 'object' && _in !== null) {
        switch (_in.type) {
          case 'inc': { if ('by' in _in) { let by = _in.by; return state + by; } break; }
          case 'dec': { if ('by' in _in) { let by = _in.by; return state - by; } break; }
          case 'reset': { { return 0; } break; }
          case 'set': { if ('value' in _in) { let v = _in.value; return v; } break; }
          case 'mul': { if ('factor' in _in) { let f = _in.factor; return state * f; } break; }
        }
        if ((_v = _in.type, _v === 'noop' || _v === 'ping')) return state;
      }
      { return -1; }
    },
    // 합집합 리터럴을 같은 switch 의 case 로 접음
    swFold: ({ state, action }) => {
      const _in = action;
      if (typeof _in === 'object' && _in !== null) {
        switch (_in.type) {
          case 'inc': { if ('by' in _in) { let by = _in.by; return state + by; } break; }
          case 'dec': { if ('by' in _in) { let by = _in.by; return state - by; } break; }
          case 'reset': { { return 0; } break; }
          case 'set': { if ('value' in _in) { let v = _in.value; return v; } break; }
          case 'mul': { if ('factor' in _in) { let f = _in.factor; return state * f; } break; }
          case 'noop': case 'ping': { { return state; } break; }
        }
      }
      { return -1; }
    },
    compiled: reducerCompiled.variants.tsp!,
    iife: ({ state, action }) => (() => {
      const _in = action; let _v;
      if (typeof _in === 'object' && _in !== null) {
        if (_in.type === 'inc' && 'by' in _in) { let by = _in.by; return state + by; }
        if (_in.type === 'dec' && 'by' in _in) { let by = _in.by; return state - by; }
        if (_in.type === 'reset') return 0;
        if (_in.type === 'set' && 'value' in _in) { let v = _in.value; return v; }
        if (_in.type === 'mul' && 'factor' in _in) { let f = _in.factor; return state * f; }
        if ((_v = _in.type, _v === 'noop' || _v === 'ping')) return state;
      }
      return -1;
    })(),
  },
  guards: {
    patty: (u) => {
      const _in = u; let _v, _v2, _v3, _v4, _v5;
      if (typeof _in === 'object' && _in !== null) {
        if (_in.role === 'admin' && (_v = _in.age, typeof _v === 'number' && _v >= 18)) { let u = _in; return 'admin:' + u.name; }
        if ('name' in _in && _in.name == null) return 'anon';
        if ((_v2 = _in.role, _v2 === 'user' || _v2 === 'guest') && 'age' in _in && _fnA(_in.age)) return 'child';
        if ((_v3 = _in.name, typeof _v3 === 'string' && _v3.startsWith('A')) && (_v4 = _in.tags, Array.isArray(_v4) && everyStr(_v4))) { let u = _in; return 'A' + u.tags.length; }
        if ('role' in _in && (_v5 = _in.role, !(_v5 === 'guest'))) return 'member';
      }
      return 'guest';
    },
    inlinePred: (u) => {
      const _in = u; let _v, _v2, _v3, _v4, _v5, _a;
      if (typeof _in === 'object' && _in !== null) {
        if (_in.role === 'admin' && (_v = _in.age, typeof _v === 'number' && _v >= 18)) { let u = _in; return 'admin:' + u.name; }
        if ('name' in _in && _in.name == null) return 'anon';
        if ((_v2 = _in.role, _v2 === 'user' || _v2 === 'guest') && 'age' in _in && (_a = _in.age, _a < 13)) return 'child';
        if ((_v3 = _in.name, typeof _v3 === 'string' && _v3.startsWith('A')) && (_v4 = _in.tags, Array.isArray(_v4) && everyStr(_v4))) { let u = _in; return 'A' + u.tags.length; }
        if ('role' in _in && (_v5 = _in.role, !(_v5 === 'guest'))) return 'member';
      }
      return 'guest';
    },
    compiled: guardsCompiled.variants.tsp!,
    iife: (u) => (() => {
      const _in = u; let _v, _v2, _v3, _v4, _v5;
      if (typeof _in === 'object' && _in !== null) {
        if (_in.role === 'admin' && (_v = _in.age, typeof _v === 'number' && _v >= 18)) { let u = _in; return 'admin:' + u.name; }
        if ('name' in _in && _in.name == null) return 'anon';
        if ((_v2 = _in.role, _v2 === 'user' || _v2 === 'guest') && 'age' in _in && _fnA(_in.age)) return 'child';
        if ((_v3 = _in.name, typeof _v3 === 'string' && _v3.startsWith('A')) && (_v4 = _in.tags, Array.isArray(_v4) && everyStr(_v4))) { let u = _in; return 'A' + u.tags.length; }
        if ('role' in _in && (_v5 = _in.role, !(_v5 === 'guest'))) return 'member';
      }
      return 'guest';
    })(),
  },
  literal: {
    patty: (c) => {
      const _in = c;
      if (_in === 'red') return 0xff0000; if (_in === 'green') return 0x00ff00; if (_in === 'blue') return 0x0000ff; if (_in === 'yellow') return 0xffff00;
      if (_in === 'purple') return 0x800080; if (_in === 'orange') return 0xffa500; if (_in === 'cyan') return 0x00ffff; if (_in === 'black') return 0x000000;
      throw new Error('x');
    },
    compiled: literalCompiled.variants.tsp!,
    switch: (c) => {
      switch (c) {
        case 'red': return 0xff0000; case 'green': return 0x00ff00; case 'blue': return 0x0000ff; case 'yellow': return 0xffff00;
        case 'purple': return 0x800080; case 'orange': return 0xffa500; case 'cyan': return 0x00ffff; case 'black': return 0x000000;
      }
      throw new Error('x');
    },
  },
};

function fsmBody(state: any, event: any) {
  const _in = state, _in2 = event; let _v;
  if (typeof _in === 'object' && _in !== null) {
    if (_in.status === 'loading') {
      if (typeof _in2 === 'object' && _in2 !== null) {
        if (_in2.type === 'success') { let e = _in2; return { status: 'success', data: e.data }; }
        if (_in2.type === 'error' && 'error' in _in2) { let error = _in2.error; return { status: 'error', error }; }
      }
    }
    if ('status' in _in && (_v = _in.status, !(_v === 'loading')) && typeof _in2 === 'object' && _in2 !== null && _in2.type === 'fetch') return { status: 'loading', startTime: 0 };
    if (_in.status === 'loading' && 'startTime' in _in && _fnT(_in.startTime) && typeof _in2 === 'object' && _in2 !== null && _in2.type === 'cancel') return { status: 'idle' };
  }
  return state;
}

const scenarios = { fsm, reducer, guards, literal } as Record<string, any>;
const name = process.argv[2]!;
const sc = scenarios[name];
const inputs = sc.makeInputs(seeded(42), N);
for (const [k, f] of Object.entries(V[name]!)) {
  for (let i = 0; i < N; i++) if (JSON.stringify(f(inputs[i])) !== JSON.stringify(sc.variants.tsp(inputs[i]))) throw new Error(`불일치 ${name}/${k}`);
}
const only = process.argv[3];
summary(() => {
  for (const [k, f] of Object.entries(V[name]!)) if (!only || k === only) bench(k, () => { for (let i = 0; i < N; i++) sink[i] = f(inputs[i]); });
});
const res: any = await run({ format: 'quiet' as any });
const rows = res.benchmarks.flatMap((b: any) => b.runs.map((r: any) => `${r.name}=${(r.stats.avg / N).toFixed(2)}`));
console.log(`${name.padEnd(8)} ${rows.join('  ')}`);
