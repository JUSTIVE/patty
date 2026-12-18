/**
 * MatchSite → JS 코드입니다. 출력은 문자열이며 원본 조각 자리는 `holeName(id)`·`bodyName(id)` 로 표시합니다.
 *
 * 선택(P.select)의 의미는 ts-pattern 5.9.2 와 똑같이 맞춥니다.
 * - 구조 패턴(객체·튜플)은 바깥 선택 저장소에 바로 씁니다. 그래서 여러 패턴 with 나 P.union 의 실패한 대안이 쓴 값이 남습니다.
 * - matcher(select·union·intersection·optional)는 자기 저장소에 모았다가 맞았을 때만 바깥에 옮깁니다.
 * - 이 컴파일러는 "실패하면 갈래 전체가 실패하는 자리"(final)에서는 옮기는 단계를 생략하고 바로 씁니다. 실패한 갈래의 값은 읽히지 않기 때문입니다.
 */
import { PattyError } from './diagnostics.ts';
import { ANON, type Arg, normalizePattern, type Pat, type Ref, rejectsUndefined, selectionKeys } from './pattern.ts';
import { type Arm, bodyName, type FnFacts, holeName, type HoleId, type MatchSite, type Param, type Syn } from './syntax.ts';

export interface CompileOptions {
  /** 출력 위치에서 겹치지 않는 식별자를 만듭니다. */
  fresh(hint: string): string;
  /** ts-pattern 의 NonExhaustiveError 를 가리키는 식별자를 돌려줍니다(프런트엔드가 import 를 더함). */
  nonExhaustiveError(): string;
  /**
   * 식 자리에서 임시 변수를 match 를 둘러싼 가장 가까운 함수(또는 모듈)에 선언할 수 있으면 true 입니다.
   * 그러면 IIFE 대신 삼항 식을 내고, 선언할 이름을 `temps` 로 돌려줍니다.
   */
  exprTemps?: boolean;
  /**
   * 식 자리에서 핸들러를 인라인하려고 매개변수 이름을 새 이름으로 바꿉니다(함수 본문 안 참조까지).
   * 없으면 식 자리의 핸들러는 호출합니다.
   */
  renameParam?(fnHole: HoleId, name: string): string;
}

export interface CompileOutput {
  /**
   * position 별 출력:
   * - return: 문장 목록. 모든 경로가 return·throw 로 끝납니다.
   * - assign: 문장 목록. 끝나면 `resultVar` 에 결과가 들어 있습니다.
   * - statement: 문장 목록.
   * - expression: 식 하나. exprTemps 면 삼항 식이고 `temps` 를 선언해야 하며, 아니면 IIFE 입니다.
   */
  code: string;
  resultVar?: string;
  temps?: string[];
  /** 모듈 최상위에 둘 선언입니다(갇힌 변수가 없는 술어 함수). */
  hoisted: string[];
}

/** 패턴을 맞출 값입니다. `code` 는 부작용 없이 여러 번 읽어도 되는 식입니다. */
interface V {
  readonly code: string;
  /** null 이 아닌 객체라고 알려져 있습니다. */
  obj?: boolean;
  /** 배열 리터럴 입력을 스칼라로 바꾼 원소들입니다. 있으면 Array.isArray·길이 검사를 생략합니다. */
  tuple?: V[];
}

interface Sink {
  /** 이 자리의 매칭이 실패하면 갈래 전체가 실패합니다. */
  final: boolean;
  /** 키에 값을 쓰는 식(콤마 식 조각)입니다. null 이면 버립니다. */
  write(key: string, value: string): string | null;
}

const DISCARD: Sink = { final: true, write: () => null };

type HandlerMode = 'return' | 'assign' | 'statement';

/** 핸들러에 넘길 인자입니다. scalar 가 있으면 구조 분해 매개변수를 객체 없이 바로 묶습니다. */
interface HArg {
  /** 실제로 쓰일 때만 부릅니다(튜플 입력을 쓸데없이 배열로 만들지 않도록). */
  code: () => string;
  vars?: Map<string, string>;
  tuple?: V[];
}

const IDENT = /^[A-Za-z_$][\w$]*$/;
const access = (obj: string, key: string) => (IDENT.test(key) ? `${obj}.${key}` : `${obj}[${JSON.stringify(key)}]`);
const and = (parts: string[]) => {
  const xs = parts.filter((p) => p !== 'true');
  return xs.length === 0 ? 'true' : xs.length === 1 ? xs[0]! : xs.map(paren).join(' && ');
};
const paren = (s: string) => (/^[\w$.!]+$/.test(s) || /^\(.*\)$/s.test(s) && balanced(s.slice(1, -1)) ? s : `(${s})`);
function balanced(s: string): boolean {
  let d = 0;
  for (const ch of s) {
    if (ch === '(') d++;
    else if (ch === ')' && --d < 0) return false;
  }
  return d === 0;
}

export function compileMatch(site: MatchSite, opts: CompileOptions): CompileOutput {
  return new Gen(site, opts).run();
}

class Gen {
  private lets: string[] = [];
  private hoisted: string[] = [];
  private refs = new Map<HoleId, string>();
  private input!: V;
  private inputWhole!: () => string;
  private resultVar?: string;
  private label?: string;
  /** 갈래별(마지막은 종결)로 평가해야 하는 부작용 있는 인자 대입문입니다. */
  private evals: string[][] = [];

  private site: MatchSite;
  private opts: CompileOptions;

  constructor(site: MatchSite, opts: CompileOptions) {
    this.site = site;
    this.opts = opts;
  }

  run(): CompileOutput {
    const { site } = this;
    if (site.position === 'expression' && !this.opts.exprTemps && hasAwaitOrYield(site)) {
      throw new PattyError('PATTY006', '매개변수 기본값·클래스 필드 안의 match 는 함수로 감싸야 하는데, `await`·`yield` 가 있어 감쌀 수 없습니다. 함수 본문의 `const x = match(...)` 문장으로 꺼내세요.', site.loc);
    }
    if (site.position === 'expression' && this.opts.exprTemps) return this.runExpr();
    const mode: HandlerMode = site.position === 'assign' ? 'assign' : site.position === 'statement' ? 'statement' : 'return';
    if (mode === 'assign') this.resultVar = this.opts.fresh('result');
    if (mode !== 'return') this.label = this.opts.fresh('match');

    const head = this.bindInput();
    this.prepass();
    const arms = site.arms.map((arm, i) => ({ ...this.arm(arm, mode, this.tail(i)), evals: this.evals[i]! }));
    const body = this.emitArms(arms, 0);
    body.push(...this.evals[site.arms.length]!);
    body.push(this.terminal(mode));

    const decl = [...head.map(([n, v]) => `const ${n} = ${v};`), ...(this.lets.length ? [`let ${this.lets.join(', ')};`] : [])];
    const stmts = [...decl, ...body].join('\n');
    let code: string;
    switch (site.position) {
      case 'return':
        code = stmts;
        break;
      case 'expression':
        code = `(() => {\n${stmts}\n})()`;
        break;
      case 'assign':
        code = `let ${this.resultVar};\n${this.label}: {\n${stmts}\n}`;
        break;
      case 'statement':
        code = `${this.label}: {\n${stmts}\n}`;
        break;
    }
    return { code, resultVar: this.resultVar, hoisted: this.hoisted };
  }

  /**
   * 식 자리: `(입력 대입, 조건1 ? 핸들러1 : 조건2 ? 핸들러2 : … : 종결)` 삼항 사슬입니다.
   * 공통 접두 묶기는 하지 않습니다(묶으면 실패 갈래를 양쪽에 복제해야 함).
   */
  private runExpr(): CompileOutput {
    const { site } = this;
    const head = this.bindInput();
    this.prepass();
    const seq = (xs: string[]) => xs.map((x) => x.replace(/;$/, ''));
    const arms = site.arms.map((arm, i) => ({ ...this.armExpr(arm, this.tail(i)), evals: seq(this.evals[i]!) }));
    let chain = (() => {
      const evals = seq(this.evals[site.arms.length]!);
      const t = this.terminalExpr();
      return evals.length ? `(${[...evals, t].join(', ')})` : t;
    })();
    for (let i = arms.length - 1; i >= 0; i--) {
      const a = arms[i]!;
      const cond = and(a.parts);
      const test = a.evals.length ? `(${[...a.evals, cond].join(', ')})` : paren(cond);
      chain = `${test} ? ${paren(a.body)} : ${chain}`;
    }
    const temps = [...head.map(([n]) => n), ...this.lets];
    const assigns = head.map(([n, v]) => `${n} = ${v}`);
    return { code: `(${[...assigns, chain].join(', ')})`, temps, hoisted: this.hoisted };
  }

  private armExpr(arm: Arm, tail: string[]): { parts: string[]; body: string } {
    const { parts, args } = this.armMatch(arm);
    return { parts, body: this.handlerExpr(arm.handler, args, tail) };
  }

  private terminalExpr(): string {
    const t = this.site.terminal;
    const tuple = this.input.tuple;
    const whole: HArg = { code: () => this.inputWhole(), tuple };
    if (t.k === 'otherwise' || (t.k === 'exhaustive' && t.handler)) return this.handlerExpr(t.handler!, [whole], []);
    const value = tuple ? `[${tuple.map((e) => e.code).join(', ')}]` : this.inputWhole();
    // 맞는 갈래가 없을 때만 지나는 길이라 여기서만 함수를 만듭니다.
    return `(() => {\nthrow new ${this.opts.nonExhaustiveError()}(${value});\n})()`;
  }

  /** 식 자리 핸들러: 매개변수를 새 이름으로 바꿀 수 있으면 `(p = 값, 본문)` 으로 인라인하고, 아니면 호출합니다. */
  private handlerExpr(h: Syn, args: HArg[], tail: string[]): string {
    const fn = h.k === 'hole' ? h.facts.fn : undefined;
    let value: string | undefined;
    if (h.k === 'hole' && fn && this.opts.renameParam && fn.arrow && !fn.async && !fn.generator && fn.body.kind === 'expr') {
      const binds = this.bindParamsExpr(h.id, fn.params, args);
      if (binds) value = `(${[...binds, holeName(fn.body.hole)].join(', ')})`;
    }
    value ??= `${this.ref(syn2ref(h))}(${args.map((a) => a.code()).join(', ')})`;
    if (!tail.length) return value;
    const r = this.tmp('ret');
    return `(${[`${r} = ${value}`, ...tail.map((x) => x.replace(/;$/, '')), r].join(', ')})`;
  }

  /** 매개변수 묶기를 대입 식 목록으로 냅니다. 이름만 바꿔서 될 모양이 아니면 null 입니다. */
  private bindParamsExpr(fnHole: HoleId, params: Param[], args: HArg[]): string[] | null {
    const out: string[] = [];
    const rename = (name: string) => {
      const n = this.opts.renameParam!(fnHole, name);
      this.lets.push(n);
      return n;
    };
    for (const [i, p] of params.entries()) {
      const arg = args[i];
      if (p.k === 'id') out.push(`${rename(p.name)} = ${arg ? arg.code() : 'void 0'}`);
      else if (p.k === 'obj' && p.props && arg?.vars && p.props.every((q) => arg.vars!.has(q.key))) {
        for (const q of p.props) out.push(`${rename(q.local)} = ${arg.vars.get(q.key)}`);
      } else if (p.k === 'arr' && p.elems && arg?.tuple) {
        p.elems.forEach((e, j) => {
          if (e !== null) out.push(`${rename(e)} = ${arg.tuple![j]?.code ?? 'void 0'}`);
        });
      } else return null;
    }
    return out;
  }

  // ── 입력과 원본 조각 ───────────────────────────────────────────

  /** 입력을 담을 [이름, 값] 목록입니다. 문장 자리는 const, 식 자리는 대입으로 씁니다. */
  private bindInput(): [string, string][] {
    const { input } = this.site;
    if (input.k === 'arr' && !input.items.some((i) => i.k === 'spread')) {
      const lines: [string, string][] = [];
      const elems: V[] = input.items.map((item) => {
        const name = this.opts.fresh('in');
        lines.push([name, this.synValue(item)]);
        return { code: name, obj: item.k === 'hole' ? item.facts.nonNullObject : false };
      });
      // 튜플 전체가 필요해지면(핸들러 인자·가드·튜플 아닌 패턴) 한 번만 만듭니다.
      let whole: string | undefined;
      const wholeDecl = lines.length;
      const materialize = () => {
        if (!whole) {
          whole = this.opts.fresh('in');
          lines.splice(wholeDecl, 0, [whole, `[${elems.map((e) => e.code).join(', ')}]`]);
        }
        return whole;
      };
      this.inputWhole = materialize;
      this.input = {
        get code() {
          return materialize();
        },
        obj: true,
        tuple: elems,
      };
      return lines;
    }
    const name = this.opts.fresh('in');
    this.inputWhole = () => name;
    this.input = { code: name, obj: input.k === 'hole' ? input.facts.nonNullObject : false };
    return [[name, this.synValue(input)]];
  }

  private synValue(s: Syn): string {
    if (s.k === 'hole') return holeName(s.id);
    if (s.k === 'lit') return litCode(s.v);
    throw new PattyError('PATTY005', 'match 입력은 식이어야 합니다.', this.site.loc);
  }

  /**
   * ts-pattern 은 사슬을 차례로 실행합니다. 갈래 i 의 인자를 평가하고, 맞으면 그 자리에서 핸들러를 부르고,
   * 그 뒤 갈래와 종결 메서드의 인자도 (맞춰 보지는 않지만) 평가합니다.
   * 부작용 있는 조각은 갈래마다 그 순서대로 임시 변수에 담고, 맞은 뒤에는 남은 갈래의 것을 핸들러 다음에 평가합니다.
   */
  private prepass(): void {
    let cur: string[] = [];
    const visit = (s: Syn | undefined) => {
      if (!s) return;
      switch (s.k) {
        case 'hole':
          if (!s.facts.pure && !s.facts.fn) {
            const name = this.tmp('arg');
            cur.push(`${name} = ${holeName(s.id)};`);
            this.refs.set(s.id, name);
          }
          break;
        case 'obj': s.props.forEach((p) => visit(p.value)); break;
        case 'arr': s.items.forEach(visit); break;
        case 'spread': visit(s.arg); break;
        case 'member': visit(s.obj); break;
        case 'call': visit(s.callee); s.args.forEach(visit); break;
      }
    };
    for (const arm of this.site.arms) {
      cur = [];
      if (arm.k === 'with') {
        arm.patterns.forEach(visit);
        visit(arm.guard);
        visit(arm.handler);
      } else {
        visit(arm.pred);
        visit(arm.handler);
      }
      this.evals.push(cur);
    }
    cur = [];
    const t = this.site.terminal;
    if (t.k !== 'run') visit(t.handler);
    this.evals.push(cur);
  }

  /** 갈래 i 가 맞은 뒤에도 평가해야 하는 뒤쪽 인자들입니다. */
  private tail(i: number): string[] {
    return this.evals.slice(i + 1).flat();
  }

  private ref(r: Ref): string {
    const known = this.refs.get(r.id);
    if (known) return known;
    let code = holeName(r.id);
    if (r.facts.fn?.closed) {
      const name = this.opts.fresh('fn');
      this.hoisted.push(`const ${name} = ${code};`);
      code = name;
    } else if (r.facts.fn) {
      code = `(${code})`;
    }
    this.refs.set(r.id, code);
    return code;
  }

  private tmp(hint: string): string {
    const n = this.opts.fresh(hint);
    this.lets.push(n);
    return n;
  }

  // ── 갈래 ─────────────────────────────────────────────────────

  private arm(arm: Arm, mode: HandlerMode, tail: string[]): { parts: string[]; body: string } {
    const { parts, args } = this.armMatch(arm);
    return { parts, body: this.handler(arm.handler, args, mode, tail) };
  }

  /** 갈래의 조건 조각과 핸들러 인자입니다. */
  private armMatch(arm: Arm): { parts: string[]; args: HArg[] } {
    const input = this.input;
    if (arm.k === 'when') {
      const whole = this.inputWhole();
      const cond = `${this.ref(syn2ref(arm.pred))}(${whole})`;
      return { parts: [cond], args: [{ code: () => whole }, { code: () => whole }] };
    }
    const pats = arm.patterns.map((p) => normalizePattern(p, arm.loc));
    let parts: string[];
    let sel: HArg | null;
    if (pats.length === 1) {
      const p = pats[0]!;
      const keys = selectionKeys(p);
      if (keys.length === 0) {
        parts = this.parts(p, input, DISCARD);
        sel = null;
      } else {
        // 한 번만, final 자리에서 고르는 키는 임시 변수 없이 핸들러에서 그 자리를 다시 읽습니다(가정 A1).
        // 가드·P.when 같은 사용자 함수가 입력을 바꿀 수 있으면 미리 읽어 둡니다.
        const lazy = arm.guard || callsUser(p) ? new Set<string>() : lazyKeys(p);
        const vars = new Map(keys.filter((k) => !lazy.has(k)).map((k) => [k, this.tmp(k === ANON ? 'sel' : `sel_${safe(k)}`)]));
        const exprs = new Map<string, string>(vars);
        const sink: Sink = {
          final: true,
          write: (k, v) => (lazy.has(k) ? (exprs.set(k, v), null) : `${vars.get(k)} = ${v}`),
        };
        parts = this.parts(p, input, sink);
        sel = exprs.has(ANON) || lazy.has(ANON)
          ? { code: () => exprs.get(ANON)! }
          : { code: () => `{ ${keys.map((k) => `${JSON.stringify(k)}: ${exprs.get(k)}`).join(', ')} }`, vars: exprs };
      }
    } else if (pats.every((p) => selectionKeys(p).length === 0)) {
      parts = [pats.map((p) => paren(this.cond(p, input, DISCARD))).join(' || ')];
      sel = null;
    } else {
      // 여러 패턴 with: 실패한 패턴이 쓴 선택이 남고, 키 순서도 실행 순서를 따르므로 객체에 바로 씁니다.
      const o = this.tmp('sels');
      const h = this.tmp('hasSel');
      const sink: Sink = {
        final: false,
        write: (k, v) => `${access(o, k)} = ${v}, ${h} = true`,
      };
      parts = [`(${o} = {}, ${h} = false, ${pats.map((p) => paren(this.cond(p, input, sink))).join(' || ')})`];
      sel = { code: () => `${h} ? (${JSON.stringify(ANON)} in ${o} ? ${o}[${JSON.stringify(ANON)}] : ${o}) : ${this.inputWhole()}` };
    }
    const whole: HArg = { code: () => this.inputWhole(), tuple: input.tuple };
    if (arm.guard) parts = [...parts, `${this.ref(syn2ref(arm.guard))}(${this.inputWhole()})`];
    return { parts: parts.filter((x) => x !== 'true'), args: [sel ?? whole, whole] };
  }

  /**
   * 갈래들을 출력합니다. 이어진 갈래들이 같은 순수 검사로 시작하면 그 검사를 if 하나로 묶습니다.
   * 그 사이에 평가할 부작용 있는 인자가 있는 갈래는 묶지 않습니다(평가 순서를 지키려고).
   */
  private emitArms(arms: { parts: string[]; body: string; evals: string[] }[], depth: number): string[] {
    const out: string[] = [];
    let i = 0;
    while (i < arms.length) {
      const a = arms[i]!;
      if (depth === 0) out.push(...a.evals);
      const head = a.parts[depth];
      if (head === undefined) {
        out.push(`{\n${a.body}\n}`);
        i++;
        continue;
      }
      let j = i + 1;
      if (shareable(head)) while (j < arms.length && arms[j]!.evals.length === 0 && arms[j]!.parts[depth] === head) j++;
      if (j - i === 1) out.push(`if (${and(a.parts.slice(depth))}) {\n${a.body}\n}`);
      else out.push(`if (${head}) {\n${this.emitArms(arms.slice(i, j), depth + 1).join('\n')}\n}`);
      i = j;
    }
    return out;
  }

  /** 맨 위 조건을 && 로 이을 조각 목록으로 냅니다(공통 접두 묶기에 씀). */
  private parts(p: Pat, v: V, sink: Sink): string[] {
    if (p.t === 'obj') return this.objParts(p, v, sink);
    if (p.t === 'tuple' && v.tuple) {
      if (v.tuple.length !== p.items.length) return ['false'];
      return p.items.flatMap((item, i) => this.parts(item, v.tuple![i]!, sink));
    }
    return [this.cond(p, v, sink)];
  }

  private terminal(mode: HandlerMode): string {
    const t = this.site.terminal;
    const tuple = this.input.tuple;
    const whole: HArg = { code: () => this.inputWhole(), tuple };
    // 핸들러 매개변수가 입력 선언과 같은 블록에 놓이면 TDZ 가 생기므로 블록으로 감쌉니다.
    if (t.k === 'otherwise' || (t.k === 'exhaustive' && t.handler)) return `{\n${this.handler(t.handler!, [whole], mode, [])}\n}`;
    // 맞는 갈래가 없을 때만 쓰므로, 튜플 입력이면 여기서만 새 배열을 만듭니다.
    const value = tuple ? `[${tuple.map((e) => e.code).join(', ')}]` : this.inputWhole();
    return `throw new ${this.opts.nonExhaustiveError()}(${value});`;
  }

  // ── 핸들러 ───────────────────────────────────────────────────

  private handler(h: Syn, args: HArg[], mode: HandlerMode, tail: string[]): string {
    const fn = h.k === 'hole' ? h.facts.fn : undefined;
    // 블록 본문의 return 뒤에는 남은 인자 평가를 끼울 수 없으므로, 그럴 때는 인라인하지 않습니다.
    if (h.k === 'hole' && fn && canInline(fn, mode) && !(fn.body.kind === 'block' && tail.length)) {
      const binds = fn.params.map((p, i) => this.bindParam(p, args[i])).join('\n');
      const body = fn.body;
      if (body.kind === 'block') return `${binds}\n{\n${bodyName(body.hole)};\n}\nreturn;`;
      const value = holeName(body.hole);
      return `${binds}\n${this.finish(value, mode, tail)}`;
    }
    const call = `${this.ref(syn2ref(h))}(${args.map((a) => a.code()).join(', ')})`;
    return this.finish(call, mode, tail);
  }

  private finish(value: string, mode: HandlerMode, tail: string[]): string {
    const rest = tail.length ? `${tail.join('\n')}\n` : '';
    switch (mode) {
      case 'return': {
        if (!rest) return `return ${value};`;
        const r = this.opts.fresh('ret');
        return `const ${r} = ${value};\n${rest}return ${r};`;
      }
      case 'assign': return `${this.resultVar} = ${value};\n${rest}break ${this.label};`;
      case 'statement': return `${value};\n${rest}break ${this.label};`;
    }
  }

  /** 매개변수는 다시 대입될 수 있으므로 let 으로 묶습니다. */
  private bindParam(p: Param, arg: HArg | undefined): string {
    if (p.k === 'complex') throw new Error('unreachable: complex 매개변수는 인라인하지 않습니다');
    if (p.k === 'obj' && p.props && arg?.vars && p.props.every((q) => arg.vars!.has(q.key))) {
      return p.props.map((q) => `let ${q.local} = ${arg.vars!.get(q.key)};`).join('\n');
    }
    if (p.k === 'arr' && p.elems && arg?.tuple) {
      return p.elems
        .map((e, i) => (e === null ? '' : `let ${e} = ${arg.tuple![i]?.code ?? 'void 0'};`))
        .filter(Boolean)
        .join('\n');
    }
    return `let ${p.text} = ${arg ? arg.code() : 'void 0'};`;
  }

  // ── 패턴 → 조건식 ─────────────────────────────────────────────

  private cond(p: Pat, v: V, sink: Sink): string {
    switch (p.t) {
      case 'any':
        return 'true';
      case 'lit':
        return litCond(v.code, p.v);
      case 'value':
        return p.eq === '===' ? `${v.code} === ${this.ref(p.ref)}` : `Object.is(${v.code}, ${this.ref(p.ref)})`;
      case 'typeof':
        return `typeof ${v.code} === "${p.type}"`;
      case 'nullish':
        return `${v.code} == null`;
      case 'nonNullable':
        return `${v.code} != null`;
      case 'guard':
        return `${this.ref(p.fn)}(${v.code})`;
      case 'instanceOf':
        return `${v.code} instanceof ${this.ref(p.ctor)}`;
      case 'check':
        return this.check(p.kind, p.args, v.code);
      case 'obj':
        return this.obj(p, v, sink);
      case 'tuple':
        return this.tuple(p, v, sink);
      case 'not':
        return `!${paren(this.cond(p.p, v, DISCARD))}`;
      case 'shape':
        return this.cond(p.p, v, DISCARD);
      case 'and':
        return this.buffered(p, sink, (s) => and(p.ps.map((q) => this.cond(q, v, s))));
      case 'select':
        return this.buffered(p, sink, (s) => {
          const w = s.write(p.key, v.code);
          return and([w === null ? 'true' : `(${w}, true)`, p.p ? this.cond(p.p, v, s) : 'true']);
        });
      case 'optional':
        return this.optional(p.p, v, sink);
      case 'or':
        return this.or(p.ps, selectionKeys(p), v, sink);
      case 'array':
        return this.array(p.p, v, sink);
    }
  }

  /**
   * P.array(p): 모든 원소가 맞아야 합니다(ts-pattern 처럼 every 라 희소 배열의 빈 자리는 건너뜀).
   * 선택은 원소마다 쓸 때마다 키별 배열에 쌓이고, 다 맞았을 때만 바깥에 배열로 옮깁니다. 빈 배열이면 키마다 [] 입니다.
   */
  private array(sub: Pat | null, v: V, sink: Sink): string {
    const isArr = `Array.isArray(${v.code})`;
    if (!sub) return isArr;
    const keys = sink === DISCARD ? [] : selectionKeys(sub);
    const local = new Map(keys.map((k) => [k, this.tmp('arr')]));
    const init = keys.length ? `${keys.map((k) => `${local.get(k)} = []`).join(', ')}, ` : '';
    const loop = this.hoistable(sub) ? this.arrayHelper(sub, v.code, keys, local) : this.arrayEvery(sub, v.code, keys, local);
    return and([isArr, keys.length ? `(${init}${loop})` : loop, keys.length ? commit(sink, keys, local) : 'true']);
  }

  /** 원소 패턴이 지역 값을 참조하지 않으면 모듈 최상위 함수로 루프를 냅니다(every 콜백보다 JavaScriptCore 에서 빠름). */
  private arrayHelper(sub: Pat, arr: string, keys: string[], local: Map<string, string>): string {
    const name = this.opts.fresh('isArrayOf');
    const a = this.opts.fresh('a');
    const i = this.opts.fresh('i');
    const n = this.opts.fresh('n');
    const e = this.opts.fresh('e');
    const params = keys.map((k) => this.opts.fresh(`l_${safe(k)}`));
    const sinkVars = new Map(keys.map((k, j) => [k, params[j]!]));
    const push: Sink = { final: false, write: (k, val) => `${sinkVars.get(k)}.push(${val})` };
    // 원소 조건의 임시 변수는 도우미 함수 안에 둡니다.
    const outer = this.lets;
    this.lets = [];
    const cond = this.cond(sub, { code: e }, keys.length ? push : DISCARD);
    const inner = this.lets;
    this.lets = outer;
    // every 와 같게: 길이는 처음에 한 번 읽고, 빈 자리(i in a 가 거짓)는 건너뜁니다.
    this.hoisted.push(
      `function ${name}(${[a, ...params].join(', ')}) {\n${inner.length ? `let ${inner.join(', ')};\n` : ''}` +
        `for (let ${i} = 0, ${n} = ${a}.length; ${i} < ${n}; ${i}++) {\nif (!(${i} in ${a})) continue;\nconst ${e} = ${a}[${i}];\n` +
        `if (!${paren(cond)}) return false;\n}\nreturn true;\n}`,
    );
    return `${name}(${[arr, ...keys.map((k) => local.get(k)!)].join(', ')})`;
  }

  private arrayEvery(sub: Pat, arr: string, keys: string[], local: Map<string, string>): string {
    const e = this.opts.fresh('e');
    const push: Sink = { final: false, write: (k, val) => `${local.get(k)}.push(${val})` };
    return `${arr}.every((${e}) => ${paren(this.cond(sub, { code: e }, keys.length ? push : DISCARD))})`;
  }

  /** 패턴이 모듈 최상위에서도 뜻이 같은지: 원본 조각이 없거나 모두 닫힌 함수입니다. */
  private hoistable(p: Pat): boolean {
    switch (p.t) {
      case 'value': return false;
      case 'guard': return !!p.fn.facts.fn?.closed;
      case 'instanceOf': return false;
      case 'check': return p.args.every((a) => a.k === 'lit');
      case 'obj': return p.props.every((x) => this.hoistable(x.p));
      case 'tuple': return p.items.every((x) => this.hoistable(x));
      case 'and': case 'or': return p.ps.every((x) => this.hoistable(x));
      case 'not': case 'optional': case 'shape': return this.hoistable(p.p);
      case 'select': case 'array': return p.p === null || this.hoistable(p.p);
      default: return true;
    }
  }

  private obj(p: Extract<Pat, { t: 'obj' }>, v: V, sink: Sink): string {
    return and(this.objParts(p, v, sink));
  }

  private objParts(p: Extract<Pat, { t: 'obj' }>, v: V, sink: Sink): string[] {
    const parts: string[] = [];
    if (!v.obj) parts.push(`typeof ${v.code} === "object" && ${v.code} !== null`);
    for (const { key, p: sub } of p.props) {
      // ts-pattern: (k in value || isOptional(sub)) && matchPattern(sub, value[k])
      if (sub.t !== 'optional' && !rejectsUndefined(sub)) parts.push(`${JSON.stringify(key)} in ${v.code}`);
      parts.push(this.child(sub, access(v.code, key), sink));
    }
    return parts;
  }

  private tuple(p: Extract<Pat, { t: 'tuple' }>, v: V, sink: Sink): string {
    if (v.tuple) {
      if (v.tuple.length !== p.items.length) return 'false';
      return and(p.items.map((item, i) => this.cond(item, v.tuple![i]!, sink)));
    }
    const parts = [`Array.isArray(${v.code})`, `${v.code}.length === ${p.items.length}`];
    p.items.forEach((item, i) => parts.push(this.child(item, `${v.code}[${i}]`, sink)));
    return and(parts);
  }

  /** 하위 값을 읽습니다. 조건에서 값을 여러 번 쓰면 임시 변수에 한 번 읽어 둡니다(가정 A1). */
  private child(sub: Pat, read: string, sink: Sink): string {
    if (singleUse(sub)) return this.cond(sub, { code: read }, sink);
    const t = this.tmp('v');
    return `(${t} = ${read}, ${this.cond(sub, { code: t }, sink)})`;
  }

  private check(kind: string, args: Arg[], c: string): string {
    const a = args.map((x) => (x.k === 'lit' ? litCode(x.v) : this.ref(x.ref)));
    switch (kind) {
      case 'startsWith': case 'endsWith': case 'includes':
        return `${c}.${kind}(${a[0]})`;
      case 'minLength': return `${c}.length >= ${a[0]}`;
      case 'length': return `${c}.length === ${a[0]}`;
      case 'maxLength': return `${c}.length <= ${a[0]}`;
      case 'regex': return `!!${c}.match(${a[0]})`;
      case 'between': return `${a[0]} <= ${c} && ${a[1]} >= ${c}`;
      case 'lt': return `${c} < ${a[0]}`;
      case 'gt': return `${c} > ${a[0]}`;
      case 'lte': return `${c} <= ${a[0]}`;
      case 'gte': return `${c} >= ${a[0]}`;
      case 'int': return `Number.isInteger(${c})`;
      case 'finite': return `Number.isFinite(${c})`;
      case 'positive': return `${c} > 0`;
      case 'negative': return `${c} < 0`;
    }
    throw new Error(`unreachable check ${kind}`);
  }

  /**
   * select·and 처럼 맞았을 때만 선택을 옮기는 matcher 입니다.
   * 바깥이 final 이거나 버리는 자리면 바로 쓰고, 아니면 지역 변수에 모았다가 맞으면 옮깁니다.
   */
  private buffered(p: Pat, sink: Sink, body: (s: Sink) => string): string {
    const keys = selectionKeys(p);
    if (sink.final || keys.length === 0) return body(sink);
    const local = new Map(keys.map((k) => [k, this.tmp('l')]));
    return and([body(varSink(local, false)), commit(sink, keys, local)]);
  }

  private optional(sub: Pat, v: V, sink: Sink): string {
    const keys = selectionKeys(sub);
    const undef = keys.length === 0 ? 'true' : `(${keys.map((k) => sink.write(k, 'void 0')).filter((x) => x !== null).join(', ') || 'void 0'}, true)`;
    const matched = this.buffered(sub, sink, (s) => this.cond(sub, v, s));
    return `(${v.code} === void 0 ? ${undef} : ${paren(matched)})`;
  }

  /**
   * P.union: 모든 키를 undefined 로 먼저 채우고, 대안을 차례로 맞춥니다.
   * 대안끼리는 같은 저장소를 써서 실패한 대안의 선택이 남습니다(ts-pattern 과 같음).
   */
  private or(ps: Pat[], keys: string[], v: V, sink: Sink): string {
    if (keys.length === 0 || sink === DISCARD) return ps.map((q) => paren(this.cond(q, v, DISCARD))).join(' || ');
    if (sink.final) {
      const view: Sink = { final: false, write: sink.write };
      const init = keys.map((k) => sink.write(k, 'void 0')).join(', ');
      return `(${init}, ${ps.map((q) => paren(this.cond(q, v, view))).join(' || ')})`;
    }
    const local = new Map(keys.map((k) => [k, this.tmp('u')]));
    const view = varSink(local, false);
    const init = keys.map((k) => `${local.get(k)} = void 0`).join(', ');
    return and([`(${init}, ${ps.map((q) => paren(this.cond(q, v, view))).join(' || ')})`, commit(sink, keys, local)]);
  }
}

function varSink(vars: Map<string, string>, final: boolean): Sink {
  return { final, write: (k, v) => `${vars.get(k)} = ${v}` };
}

function commit(sink: Sink, keys: string[], local: Map<string, string>): string {
  const ws = keys.map((k) => sink.write(k, local.get(k)!)).filter((x) => x !== null);
  return ws.length ? `(${ws.join(', ')}, true)` : 'true';
}

/** 부작용·대입·호출이 없는 검사만 갈래끼리 나눠 씁니다. */
function shareable(part: string): boolean {
  return /^typeof [\w$.]+ === "object" && [\w$.]+ !== null$/.test(part) || /^[\w$.]+ === ("[^"\\]*"|-?\d+(\.\d+)?|true|false|null|void 0)$/.test(part) || /^"[^"\\]*" in [\w$.]+$/.test(part);
}

/**
 * 핸들러에서 다시 읽어도 되는 선택 키입니다: 패턴 전체에서 한 번만 고르고, 그 자리가 final(실패하면 갈래 전체 실패)인 키.
 * union·optional·array 안은 값이 실행에 따라 달라지므로 뺍니다.
 */
function lazyKeys(p: Pat): Set<string> {
  const count = new Map<string, number>();
  const dynamic = new Set<string>();
  const walk = (q: Pat, fin: boolean) => {
    switch (q.t) {
      case 'obj': q.props.forEach((x) => walk(x.p, fin)); break;
      case 'tuple': q.items.forEach((x) => walk(x, fin)); break;
      case 'and': q.ps.forEach((x) => walk(x, fin)); break;
      case 'select':
        count.set(q.key, (count.get(q.key) ?? 0) + 1);
        if (!fin) dynamic.add(q.key);
        if (q.p) walk(q.p, fin);
        break;
      case 'or': q.ps.forEach((x) => walk(x, false)); break;
      case 'optional': walk(q.p, false); break;
      case 'array': if (q.p) walk(q.p, false); break;
    }
  };
  walk(p, true);
  return new Set([...count].filter(([k, n]) => n === 1 && !dynamic.has(k)).map(([k]) => k));
}

function callsUser(p: Pat): boolean {
  switch (p.t) {
    case 'guard': case 'instanceOf': return true;
    case 'obj': return p.props.some((x) => callsUser(x.p));
    case 'tuple': return p.items.some(callsUser);
    case 'and': case 'or': return p.ps.some(callsUser);
    case 'not': case 'optional': case 'shape': return callsUser(p.p);
    case 'select': case 'array': return p.p !== null && callsUser(p.p);
    default: return false;
  }
}

function singleUse(p: Pat): boolean {
  switch (p.t) {
    case 'any': case 'typeof': case 'nullish': case 'nonNullable': case 'value': case 'guard': case 'instanceOf':
      return true;
    case 'lit':
      return !(typeof p.v === 'number' && Number.isNaN(p.v));
    case 'select':
      return p.p === null;
    default:
      return false;
  }
}

function canInline(fn: FnFacts, mode: HandlerMode): boolean {
  if (!fn.arrow || fn.async || fn.generator) return false;
  if (fn.params.some((p) => p.k === 'complex')) return false;
  if (fn.body.kind === 'block') return mode === 'return' && !fn.body.hasVar;
  return true;
}

function syn2ref(s: Syn): Ref {
  if (s.k === 'hole') return { id: s.id, facts: s.facts };
  throw new PattyError('PATTY005', '핸들러·가드는 식이어야 합니다.');
}

function hasAwaitOrYield(site: MatchSite): boolean {
  let found = false;
  const visit = (s: Syn | undefined) => {
    if (!s || found) return;
    if (s.k === 'hole') found ||= !!s.facts.hasAwaitOrYield;
    else if (s.k === 'obj') s.props.forEach((p) => visit(p.value));
    else if (s.k === 'arr') s.items.forEach(visit);
    else if (s.k === 'spread') visit(s.arg);
    else if (s.k === 'member') visit(s.obj);
    else if (s.k === 'call') { visit(s.callee); s.args.forEach(visit); }
  };
  visit(site.input);
  for (const a of site.arms) {
    if (a.k === 'with') { a.patterns.forEach(visit); visit(a.guard); visit(a.handler); }
    else { visit(a.pred); visit(a.handler); }
  }
  if (site.terminal.k !== 'run') visit(site.terminal.handler);
  return found;
}

const safe = (k: string) => k.replace(/[^\w$]/g, '_');

export function litCode(v: string | number | boolean | bigint | null | undefined): string {
  if (v === undefined) return 'void 0';
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'bigint') return `${v}n`;
  if (typeof v === 'number') {
    if (Number.isNaN(v)) return '(0 / 0)';
    if (v === Infinity) return '(1 / 0)';
    if (v === -Infinity) return '(-1 / 0)';
    if (Object.is(v, -0)) return '-0';
    return v < 0 ? `(${v})` : String(v);
  }
  return String(v);
}

/** ts-pattern 은 리터럴을 Object.is 로 비교합니다. 0·-0·NaN 만 === 와 다릅니다. */
export function litCond(c: string, v: string | number | boolean | bigint | null | undefined): string {
  if (typeof v === 'number') {
    if (Number.isNaN(v)) return `${c} !== ${c}`;
    if (v === 0) return `Object.is(${c}, ${litCode(v)})`;
  }
  return `${c} === ${litCode(v)}`;
}
