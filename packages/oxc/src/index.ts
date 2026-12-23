/**
 * @justive/patty-oxc — oxc-parser 로 읽고 원본 텍스트에 바로 이어 붙이는 프런트엔드입니다.
 *
 * Babel 프런트엔드와 하는 일은 같습니다(사슬 인식 → MatchSite → 코어 → 출력). 다른 점은 출력 방식입니다.
 * AST 를 고치지 않고 원본 텍스트에 편집을 쌓습니다. 편집은 문자열로 바로 굳히지 않고
 * "구멍 있는 틀"로 두었다가 마지막에 바깥 편집부터 재귀로 그립니다. 그래서 중첩 match 와
 * 매개변수 이름 바꾸기가 처리 순서와 상관없이 맞게 들어갑니다. 맨 바깥 편집만 magic-string 에 넣어 소스맵을 유지합니다.
 */
import { analyze, type Scope, type ScopeManager, type Variable } from '@typescript-eslint/scope-manager';
import MagicString from 'magic-string';
import { parseSync } from 'oxc-parser';
import { resolve } from 'node:path';
import {
  type Arm, compileIsMatching, compileMatch, formatDiagnostic, type FnFacts, type HoleFacts, type Loc, type MatchSite, type Param,
  PattyError, type Position, type Syn, type Terminal, type ValueKind, type Whole,
} from '@justive/patty-core';
import type { TypeProvider } from '@justive/patty-types';

export interface OxcTransformOptions {
  /** 타입 제공자입니다. 동적 패턴을 만났을 때만 씁니다. */
  typeProvider?: () => TypeProvider;
  sourceMap?: boolean;
}

export interface OxcTransformResult {
  code: string;
  map?: ReturnType<MagicString['generateMap']>;
  compiled: number;
  ignored: Loc[];
  /** @justive/patty-runtime 으로 맞추는 런타임 값 패턴의 위치입니다. */
  runtime: Loc[];
}

type N = any; // oxc 의 ESTree 노드. 필요한 필드만 씁니다.

const IGNORE = /(^|\s)patty-ignore(\s|$)/;
const HOLE = /__patty_hole_(\d+)__/g;
const BODY = /__patty_body_(\d+)__;/g;
const WRAPPERS = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion', 'ParenthesizedExpression']);

export class PattyOxcError extends Error {}

/** ts-pattern 을 import 하지 않는 파일은 파싱 없이 그대로 돌려줍니다. */
export function transform(file: string, code: string, options: OxcTransformOptions = {}): OxcTransformResult | null {
  // ts-pattern 을 모듈 이름으로 쓰는 파일만 봅니다(주석에 이름만 나오는 파일은 건너뜀).
  if (!/['"]ts-pattern['"]/.test(code)) return null;
  // JS 파일도 TS-ESTree 모양으로 받아야 scope-manager 가 읽습니다.
  const parsed = parseSync(file, code, { range: true, astType: 'ts' });
  if (parsed.errors.length) return null; // 문법 오류는 다음 단계(번들러·TS)가 보고하게 둡니다.
  return new OxcFile(file, code, parsed.program, parsed.comments, options).run();
}

interface Edit {
  start: number;
  end: number;
  /** 구멍 있는 틀. 구멍은 holeName·bodyName 표시입니다. */
  template: string;
  /** 구멍 번호 → 원본 범위와 종류(식이면 괄호로 감쌈) */
  holes: Map<number, Span>;
  kind: 'replace' | 'before' | 'after';
}

interface Span {
  start: number;
  end: number;
  expr: boolean;
}

class OxcFile {
  private parents = new Map<N, N>();
  private sm: ScopeManager;
  private refs = new Map<N, Variable | null>();
  private names = new Set<string>();
  private edits: Edit[] = [];
  private holes = new Map<number, Span>();
  private holeNodes = new Map<number, N>();
  private fnNodes = new Map<number, N>();
  /** 안쪽 match 를 컴파일하며 블록으로 바꾼 화살표 식 본문의 시작 위치입니다(바깥 사슬은 이를 블록 본문으로 봅니다). */
  private blockBodies = new Set<number>();
  private next = 0;
  private importVars = new Map<Variable, string>();
  private importDecls: N[] = [];
  private namespaces = new Set<Variable>();
  private neName: string | undefined;
  private runtimeNames = new Map<string, string>();
  private runtimeLocs: Loc[] = [];
  private lineStarts: number[];
  private provider: TypeProvider | undefined;
  private file: string;
  private code: string;
  private program: N;
  private comments: { value: string; start: number; end: number }[];
  private options: OxcTransformOptions;

  constructor(file: string, code: string, program: N, comments: { value: string; start: number; end: number }[], options: OxcTransformOptions) {
    this.file = resolve(file);
    this.code = code;
    this.program = program;
    this.comments = comments;
    this.options = options;
    this.lineStarts = [0];
    for (let i = 0; i < code.length; i++) if (code[i] === '\n') this.lineStarts.push(i + 1);
    walk(program, (node, parent) => {
      if (parent) this.parents.set(node, parent);
      if (node.type === 'Identifier') this.names.add(node.name);
    });
    this.sm = analyze(program, { sourceType: 'module', lib: ['esnext'] });
    for (const scope of this.sm.scopes) for (const r of scope.references) this.refs.set(r.identifier, r.resolved);
  }

  run(): OxcTransformResult | null {
    if (!this.findImports()) return null;
    const roots: { node: N; depth: number; kind: 'match' | 'isMatching' }[] = [];
    walk(this.program, (node) => {
      if (node.type !== 'CallExpression') return;
      if (this.isImported(node.callee, 'match')) roots.push({ node, depth: this.depth(node), kind: 'match' });
      else if (this.isImported(node.callee, 'isMatching')) roots.push({ node, depth: this.depth(node), kind: 'isMatching' });
    });
    if (!roots.length) return null;
    roots.sort((a, b) => b.depth - a.depth);
    const ignored: Loc[] = [];
    let compiled = 0;
    for (const { node, kind } of roots) {
      if (kind === 'isMatching') {
        const stmt = this.statementOf(node);
        if (this.ignoreBefore(node.start) || (stmt && this.ignoreBefore(stmt.start))) {
          ignored.push(this.loc(node.start));
          continue;
        }
        this.compileIsMatchingCall(node);
        compiled++;
        continue;
      }
      const chain = this.readChain(node);
      if (chain.ignored) {
        ignored.push(this.loc(chain.terminal.start));
        continue;
      }
      this.compileChain(chain);
      compiled++;
    }
    this.pruneImports();
    const ms = new MagicString(this.code);
    for (const e of this.maximal(this.edits, 0, this.code.length + 1)) {
      const text = this.renderEdit(e);
      if (e.kind === 'replace') ms.overwrite(e.start, e.end, text);
      else if (e.kind === 'before') ms.appendLeft(e.start, text);
      else ms.appendRight(e.start, text);
    }
    return {
      code: ms.toString(),
      map: this.options.sourceMap ? ms.generateMap({ source: this.file, includeContent: true, hires: true }) : undefined,
      compiled,
      ignored,
      runtime: this.runtimeLocs,
    };
  }

  // ── 그리기 ────────────────────────────────────────────────────

  /**
   * [start, end) 범위를 그릴 때 적용할 편집입니다: 범위 안에 있고, 범위 안의 다른 바꾸기 편집에 들어 있지 않은 것.
   * 들어 있는 편집은 바깥 편집이 자기 구멍을 그릴 때 적용됩니다.
   */
  private maximal(edits: Edit[], start: number, end: number): Edit[] {
    const inside = edits.filter((e) => inRange(e, start, end));
    return inside.filter((e) => !inside.some((o) => o !== e && o.kind === 'replace' && covers(o, e)));
  }

  /** 원본 범위를 편집을 적용해 그립니다. */
  private render(start: number, end: number): string {
    const edits = this.maximal(this.edits, start, end).sort((a, b) => a.start - b.start || order(a) - order(b));
    let out = '';
    let pos = start;
    for (const e of edits) {
      out += this.code.slice(pos, e.start);
      out += this.renderEdit(e);
      pos = e.kind === 'replace' ? e.end : e.start;
    }
    return out + this.code.slice(pos, end);
  }

  private renderEdit(e: Edit): string {
    return e.template
      .replace(BODY, (_m, id) => {
        const s = e.holes.get(Number(id))!;
        return this.render(s.start, s.end);
      })
      .replace(HOLE, (_m, id) => {
        const s = e.holes.get(Number(id))!;
        const text = this.render(s.start, s.end);
        return s.expr && !/^[\w$.]+$/.test(text) ? `(${text})` : text;
      });
  }

  private edit(start: number, end: number, template: string, kind: Edit['kind'] = 'replace'): void {
    const holes = new Map<number, Span>();
    for (const m of template.matchAll(/__patty_(?:hole|body)_(\d+)__/g)) holes.set(Number(m[1]), this.holes.get(Number(m[1]))!);
    this.edits.push({ start, end, template, holes, kind });
  }

  // ── import 추적 ───────────────────────────────────────────────

  private findImports(): boolean {
    const moduleScope = this.sm.scopes.find((s) => s.type === 'module');
    if (!moduleScope) return false;
    for (const stmt of this.program.body) {
      if (stmt.type !== 'ImportDeclaration' || stmt.source.value !== 'ts-pattern' || stmt.importKind === 'type') continue;
      this.importDecls.push(stmt);
      for (const s of stmt.specifiers) {
        const v = moduleScope.set.get(s.local.name);
        if (!v) continue;
        if (s.type === 'ImportNamespaceSpecifier') this.namespaces.add(v);
        else if (s.type === 'ImportSpecifier' && s.importKind !== 'type') {
          const exported = s.imported.type === 'Identifier' ? s.imported.name : s.imported.value;
          // ts-pattern 은 P 를 Pattern 이라는 이름으로도 내보냅니다.
          this.importVars.set(v, exported === 'Pattern' ? 'P' : exported);
        }
      }
    }
    return this.importDecls.length > 0;
  }

  private isImported(node: N, name: string): boolean {
    if (node?.type === 'Identifier') {
      const v = this.refs.get(node);
      return !!v && this.importVars.get(v) === name;
    }
    if (node?.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' && node.property.type === 'Identifier') {
      const v = this.refs.get(node.object);
      const prop = node.property.name === 'Pattern' ? 'P' : node.property.name;
      return prop === name && !!v && this.namespaces.has(v);
    }
    return false;
  }

  private pruneImports(): void {
    const replaced = this.edits.filter((e) => e.kind === 'replace');
    // 참조가 출력에 남으면 살아 있습니다: 어떤 바꾸기 편집에도 안 덮였거나, 어떤 편집(삽입 포함, 예: 변수 대입 자리의
    // 앞 삽입)의 구멍으로 다시 나오는 경우.
    const live = (v: Variable) =>
      v.references.some((r) => {
        const id = r.identifier as N;
        const covered = replaced.some((e) => id.start >= e.start && id.end <= e.end);
        return !covered || this.edits.some((e) => this.inHole(e, id));
      });
    for (const decl of this.importDecls) {
      const keep: string[] = [];
      let changed = false;
      let defaultOrNs: string | undefined;
      for (const s of decl.specifiers) {
        const text = this.code.slice(s.start, s.end);
        if (s.type === 'ImportDefaultSpecifier') { defaultOrNs = text; continue; }
        const v = this.sm.scopes.find((sc) => sc.type === 'module')!.set.get(s.local.name);
        if (s.type === 'ImportNamespaceSpecifier') {
          if (v && !live(v)) changed = true;
          else defaultOrNs = text;
          continue;
        }
        const exported = v ? this.importVars.get(v) : undefined;
        if (v && (exported === 'match' || exported === 'P' || exported === 'isMatching') && !live(v)) { changed = true; continue; }
        keep.push(text);
      }
      if (this.neName && decl === this.importDecls[0] && ![...this.importVars.values()].includes('NonExhaustiveError')) {
        keep.push(`NonExhaustiveError as ${this.neName}`);
        changed = true;
      }
      if (!changed) continue;
      const parts = [defaultOrNs, keep.length ? `{ ${keep.join(', ')} }` : undefined].filter(Boolean);
      // import * as ns 와 {..} 는 한 문장에 함께 못 쓰므로 나눕니다.
      const text = parts.length === 0 ? '' : defaultOrNs?.startsWith('*') && keep.length
        ? `import ${defaultOrNs} from 'ts-pattern';\nimport { ${keep.join(', ')} } from 'ts-pattern';`
        : `import ${parts.join(', ')} from 'ts-pattern';`;
      this.edit(decl.start, decl.end, text);
    }
  }

  /** 식별자가 편집의 구멍(원본이 그대로 다시 나오는 자리) 안에 있는지입니다. */
  private inHole(e: Edit, id: N): boolean {
    for (const s of e.holes.values()) if (id.start >= s.start && id.end <= s.end) return true;
    return false;
  }

  /** @justive/patty-runtime 의 도우미 import 를 (처음 쓸 때) 파일 맨 앞에 더하고 지역 이름을 돌려줍니다. */
  private runtimeName(name: string): string {
    const known = this.runtimeNames.get(name);
    if (known) return known;
    const local = this.fresh(name);
    this.edit(0, 0, `import { ${name} as ${local} } from '@justive/patty-runtime';\n`, 'before');
    this.runtimeNames.set(name, local);
    return local;
  }

  private nonExhaustiveName(): string {
    if (this.neName) return this.neName;
    for (const [v, exported] of this.importVars) if (exported === 'NonExhaustiveError') return (this.neName = v.name);
    return (this.neName = this.fresh('NonExhaustiveError'));
  }

  // ── 사슬 읽기 ─────────────────────────────────────────────────

  private readChain(match: N): { match: N; terminal: N; steps: { method: string; args: N[] }[]; ignored: boolean } {
    // patty-ignore 는 사슬을 읽기 전에 봅니다(풀 수 없는 사슬에서 나는 에러도 피할 수 있게).
    const firstStmt = this.statementOf(match);
    if (this.ignoreBefore(match.start) || (!!firstStmt && this.ignoreBefore(firstStmt.start) && !this.nestedBetween(firstStmt, this.chainTop(match)))) {
      return { match, terminal: match, steps: [], ignored: true };
    }
    const steps: { method: string; args: N[] }[] = [];
    let cur = match;
    for (;;) {
      const member = this.parents.get(cur);
      const call = member && this.parents.get(member);
      if (member?.type !== 'MemberExpression' || member.object !== cur || member.computed || member.property.type !== 'Identifier' || call?.type !== 'CallExpression' || call.callee !== member) {
        // 종결 메서드 없이 문장으로 끝난 사슬은 값을 버리므로, 맞는 핸들러만 부르면 됩니다.
        if (steps.length > 0 && member?.type === 'ExpressionStatement') break;
        throw this.fail(cur, new PattyError('PATTY001', 'match 사슬이 .exhaustive()·.otherwise()·.run() 으로 끝나는 한 식이어야 합니다.'));
      }
      const method = member.property.name;
      if (call.arguments.some((a: N) => a.type === 'SpreadElement')) throw this.fail(call, new PattyError('PATTY003', `.${method}() 에 스프레드 인자를 쓸 수 없습니다.`));
      cur = call;
      if (method === 'returnType' || method === 'narrow') continue;
      steps.push({ method, args: call.arguments });
      if (method === 'exhaustive' || method === 'otherwise' || method === 'run') break;
      if (method !== 'with' && method !== 'when') throw this.fail(call, new PattyError('PATTY005', `지원하지 않는 메서드 .${method}() 입니다.`));
    }
    return { match, terminal: cur, steps, ignored: false };
  }

  /** 사슬의 가장 바깥 호출입니다(종결 여부와 상관없이). */
  private chainTop(match: N): N {
    let cur = match;
    for (;;) {
      const member = this.parents.get(cur);
      const call = member && this.parents.get(member);
      if (member?.type === 'MemberExpression' && member.object === cur && call?.type === 'CallExpression' && call.callee === member) cur = call;
      else return cur;
    }
  }

  private ignoreBefore(pos: number): boolean {
    return this.comments.some((c) => c.end <= pos && /^\s*$/.test(this.code.slice(c.end, pos)) && IGNORE.test(c.value.trim()));
  }

  /** 문장 주석은 그 문장의 가장 바깥 사슬들에만 적용합니다(다른 match 의 핸들러·패턴 안 사슬까지 건너뛰지 않음). */
  private nestedBetween(stmt: N, terminal: N): boolean {
    for (let p = this.parents.get(terminal); p && p !== stmt; p = this.parents.get(p)) {
      if (p.type === 'CallExpression' && this.isImported(p.callee, 'match')) return true;
    }
    return false;
  }

  // ── MatchSite ────────────────────────────────────────────────

  private compileChain(chain: { match: N; terminal: N; steps: { method: string; args: N[] }[] }): void {
    const { match, terminal } = chain;
    const position = this.positionOf(terminal);
    try {
      if (match.arguments.length !== 1) throw new PattyError('PATTY005', 'match() 는 인자를 하나 받습니다.');
      const arms: Arm[] = [];
      let term: Terminal | undefined;
      for (const { method, args } of chain.steps) {
        if (method === 'with') arms.push(this.withArm(args));
        else if (method === 'when') arms.push({ k: 'when', pred: this.hole(args[0]), handler: this.hole(args[1]), loc: this.loc(args[0].start) });
        else if (method === 'otherwise') term = { k: 'otherwise', handler: this.hole(args[0]) };
        else if (method === 'exhaustive') term = args[0] ? { k: 'exhaustive', handler: this.hole(args[0]) } : { k: 'exhaustive' };
        else term = { k: 'run' };
      }
      const site: MatchSite = { input: this.inputSyn(match.arguments[0]), arms, terminal: term ?? { k: 'none' }, position, loc: this.loc(terminal.start) };
      const anchor = position === 'expression' ? this.tempAnchor(terminal) : null;
      const out = compileMatch(site, {
        fresh: (hint) => this.fresh(hint),
        nonExhaustiveError: () => this.nonExhaustiveName(),
        runtime: (name) => this.runtimeName(name),
        exprTemps: !!anchor,
        renameParam: (id, name) => this.renameParam(id, name),
      });
      this.runtimeLocs.push(...(out.runtime ?? []));
      this.emit(terminal, position, out.code, out.resultVar);
      if (anchor && out.temps?.length) this.declareTemps(anchor, out.temps);
      if (out.hoisted.length) this.hoistCode(out.hoisted);
    } catch (e) {
      if (e instanceof PattyError) throw this.fail(match, e);
      throw e;
    }
  }

  private compileIsMatchingCall(call: N): void {
    try {
      const args = call.arguments as N[];
      if (args.some((a) => a.type === 'SpreadElement')) throw new PattyError('PATTY003', 'isMatching() 에 스프레드 인자를 쓸 수 없습니다.');
      if (args.length !== 1 && args.length !== 2) throw new PattyError('PATTY005', 'isMatching() 은 인자를 하나나 둘 받습니다.');
      const out = compileIsMatching(this.patternSyn(args[0]), args[1] ? this.hole(args[1]) : null, {
        fresh: (hint) => this.fresh(hint),
        nonExhaustiveError: () => this.nonExhaustiveName(),
        runtime: (name) => this.runtimeName(name),
      }, this.loc(call.start));
      this.runtimeLocs.push(...(out.runtime ?? []));
      this.edit(call.start, call.end, `(${out.code})`);
      if (out.hoisted.length) this.hoistCode(out.hoisted);
    } catch (e) {
      if (e instanceof PattyError) throw this.fail(call, e);
      throw e;
    }
  }

  private hoistCode(hoisted: string[]): void {
    // import 문 자체는 나중에 정리 편집으로 바뀔 수 있어, import 뒤 첫 문장 앞에 넣습니다.
    const body = this.program.body as N[];
    const first = body.find((s) => s.type !== 'ImportDeclaration');
    const at = first ? first.start : this.code.length;
    this.edit(at, at, `${hoisted.join('\n')}\n`, 'before');
  }

  private withArm(args: N[]): Arm {
    if (args.length < 2) throw new PattyError('PATTY005', '.with() 에는 패턴과 핸들러가 필요합니다.');
    const handler = args[args.length - 1];
    const loc = this.loc(args[0].start);
    if (args.length === 3 && this.isFunctionValue(args[1])) {
      return { k: 'with', patterns: [this.patternSyn(args[0])], guard: this.hole(args[1]), handler: this.hole(handler), loc };
    }
    return { k: 'with', patterns: args.slice(0, -1).map((a) => this.patternSyn(a)), handler: this.hole(handler), loc };
  }

  private isFunctionValue(node: N): boolean {
    const n = unwrap(node);
    if (isFunction(n)) return true;
    if (n.type === 'ObjectExpression' || n.type === 'ArrayExpression' || n.type === 'Literal' || this.isPRooted(n)) return false;
    return this.typeOf(node) === 'function';
  }

  private inputSyn(node: N): Syn {
    const n = unwrap(node);
    if (n.type === 'ArrayExpression' && n.elements.every((e: N) => e && e.type !== 'SpreadElement')) {
      return { k: 'arr', items: n.elements.map((e: N) => literalSyn(e) ?? this.hole(e)) };
    }
    return this.hole(node);
  }

  /** inl: 같은 모듈의 const 패턴을 펼치는 중이면, 그 패턴을 쓰는 자리입니다. */
  private patternSyn(node: N, inl: { use: N; seen: Set<N> } | null = null): Syn {
    const n = unwrap(node);
    const lit = literalSyn(n);
    if (lit) return lit;
    if (n.type === 'ObjectExpression') {
      const props: Extract<Syn, { k: 'obj' }>['props'] = [];
      const whole = this.wholeOf(node, inl);
      for (const p of n.properties) {
        // { ...pat } 의 pat 이 펼칠 수 있는 const 객체 패턴이면 그 속성을 그 자리에 넣습니다.
        if (p.type === 'SpreadElement') {
          const spread = this.constPattern(p.argument, inl);
          if (spread?.k === 'obj') { props.push(...spread.props); continue; }
          return { k: 'unsupported', what: '객체 패턴의 스프레드', loc: this.loc(p.start), whole };
        }
        if (p.type !== 'Property' || p.kind !== 'init' || p.method) return { k: 'unsupported', what: '객체 패턴의 메서드', loc: this.loc(p.start) };
        const k = propKey(p);
        let key: string | { hole: number; facts: HoleFacts };
        if (k !== null) key = k;
        else {
          const kh = inl ? this.inlineHole(p.key, inl) : this.hole(p.key);
          if (kh.k !== 'hole') return { k: 'unsupported', what: '객체 패턴의 계산된 키', loc: this.loc(p.start) };
          key = { hole: kh.id, facts: kh.facts };
        }
        props.push({ key, value: this.patternSyn(p.value, inl) });
      }
      return { k: 'obj', props, whole };
    }
    if (n.type === 'ArrayExpression') {
      const items: Syn[] = [];
      for (const e of n.elements) {
        if (!e) return { k: 'unsupported', what: '배열 패턴의 빈 자리', loc: this.loc(n.start) };
        items.push(e.type === 'SpreadElement' ? { k: 'spread', arg: this.patternSyn(e.argument, inl) } : this.patternSyn(e, inl));
      }
      return { k: 'arr', items, whole: this.wholeOf(node, inl) };
    }
    if (this.isPRooted(n)) return this.pSyn(n, inl);
    // 같은 모듈의 const 패턴은 펼칩니다. 안의 원본 조각은 쓰는 자리로 옮겨도 뜻이 같을 때만 씁니다(inlineHole).
    if (n.type === 'Identifier') {
      const v = this.refs.get(n);
      const def = v?.defs[0];
      if (def?.type === 'Variable' && def.parent?.kind === 'const' && def.node.init && !inl?.seen.has(def.node)) {
        const next = { use: inl?.use ?? n, seen: new Set([...(inl?.seen ?? []), def.node]) };
        const syn = this.patternSyn(def.node.init, next);
        if (!blocksInline(syn)) return syn;
      }
    }
    if (inl) return this.inlineHole(node, inl);
    return this.hole(node);
  }

  /**
   * const 패턴을 펼칠 때의 원본 조각입니다(Babel 프런트엔드와 같은 규칙).
   * 함수 리터럴은 함수 밖 변수가 쓰는 자리에서도 같은 바인딩이어야 하고,
   * 그 밖의 순수 식은 쓰는 변수가 const(또는 import)이고 쓰는 자리에서도 같은 바인딩이어야 합니다.
   */
  private inlineHole(node: N, inl: { use: N }): Syn {
    const n = unwrap(node);
    if (n.type === 'Identifier' && !this.refs.get(n) && ['undefined', 'NaN', 'Infinity'].includes(n.name)) return this.hole(node);
    const fn = n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression';
    if (!fn && !isPure(node)) return { k: 'unsupported', what: '부작용 있는 조각' };
    const useScope = this.scopeOf(inl.use);
    const sameFunction = this.functionOf(node) === this.functionOf(inl.use);
    const refs: { name: string; resolved: Variable | null }[] = [];
    if (fn) {
      const scope = this.sm.acquire(n);
      for (const r of scope?.through ?? []) refs.push({ name: r.identifier.name, resolved: r.resolved });
      let usesThis = false;
      walk(n.body, (m) => { if (m.type === 'ThisExpression' || m.type === 'Super' || m.type === 'MetaProperty') usesThis = true; },
        (m) => m.type === 'FunctionExpression' || m.type === 'FunctionDeclaration');
      if (n.type === 'ArrowFunctionExpression' && usesThis && !sameFunction) return { k: 'unsupported', what: 'this' };
    } else {
      let bad = false;
      walk(n, (m) => {
        if (m.type === 'Identifier' && this.refs.has(m)) refs.push({ name: m.name, resolved: this.refs.get(m)! });
        if (m.type === 'ThisExpression' && !sameFunction) bad = true;
      });
      if (bad) return { k: 'unsupported', what: 'this' };
      for (const r of refs) {
        const def = r.resolved?.defs[0];
        if (r.resolved && !(def?.type === 'ImportBinding' || (def?.type === 'Variable' && def.parent?.kind === 'const'))) return { k: 'unsupported', what: '다시 대입될 수 있는 변수' };
      }
    }
    for (const r of refs) if (resolveName(useScope, r.name) !== r.resolved) return { k: 'unsupported', what: '쓰는 자리에서 다른 바인딩' };
    return this.hole(node, true);
  }

  /** 구문 전체를 담은 구멍(코어가 못 풀면 런타임 패턴으로 씀)입니다. 옮겨도 뜻이 같을 때만 만듭니다. */
  private wholeOf(node: N, inl: { use: N; seen: Set<N> } | null): Whole | undefined {
    const h = inl ? this.inlineHole(node, inl) : this.hole(node);
    return h.k === 'hole' ? { id: h.id, facts: h.facts } : undefined;
  }

  /** 식별자가 펼칠 수 있는 const 패턴(객체·배열 리터럴)이면 그 Syn 입니다. */
  private constPattern(node: N, inl: { use: N; seen: Set<N> } | null): Syn | null {
    const n = unwrap(node);
    if (n.type !== 'Identifier') return null;
    const def = this.refs.get(n)?.defs[0];
    if (def?.type !== 'Variable' || def.parent?.kind !== 'const' || !def.node.init || inl?.seen.has(def.node)) return null;
    const init = unwrap(def.node.init);
    if (init.type !== 'ObjectExpression' && init.type !== 'ArrayExpression') return null;
    const syn = this.patternSyn(def.node.init, { use: inl?.use ?? n, seen: new Set([...(inl?.seen ?? []), def.node]) });
    return blocksInline(syn) ? null : syn;
  }

  /** 노드를 품는 가장 안쪽 스코프입니다. */
  private scopeOf(node: N): Scope | null {
    for (let cur: N | undefined = node; cur; cur = this.parents.get(cur)) {
      const scope = this.sm.acquire(cur, true);
      if (scope) return scope;
    }
    return this.sm.globalScope;
  }

  private pSyn(n: N, inlining: { use: N; seen: Set<N> } | null): Syn {
    if (n.type === 'Identifier') return { k: 'P' };
    if (n.type === 'MemberExpression') {
      if (this.isImported(n, 'P')) return { k: 'P' };
      const k = n.computed ? (n.property.type === 'Literal' && typeof n.property.value === 'string' ? n.property.value : null) : n.property.name;
      if (k === null) return { k: 'unsupported', what: 'P 의 계산된 멤버', loc: this.loc(n.start) };
      return { k: 'member', obj: this.pSyn(n.object, inlining), prop: k };
    }
    if (n.type === 'CallExpression') {
      const whole = this.wholeOf(n, inlining);
      const args: Syn[] = [];
      for (const a of n.arguments as N[]) {
        if (a.type !== 'SpreadElement') { args.push(this.patternSyn(a, inlining)); continue; }
        // P.union(...XS) 의 XS 가 펼칠 수 있는 const 배열이면 원소를 인자로 넣습니다.
        const spread = this.constPattern(a.argument, inlining);
        if (spread?.k === 'arr' && !spread.items.some((i) => i.k === 'spread')) { args.push(...spread.items); continue; }
        return { k: 'unsupported', what: '인자 스프레드', loc: this.loc(n.start), whole };
      }
      return { k: 'call', callee: this.pSyn(n.callee, inlining), args, whole };
    }
    return { k: 'unsupported', what: 'P 식', loc: this.loc(n.start) };
  }

  private isPRooted(n: N): boolean {
    for (let cur = n; ; ) {
      if (this.isImported(cur, 'P')) return true;
      if (cur.type === 'MemberExpression') cur = cur.object;
      else if (cur.type === 'CallExpression') cur = cur.callee;
      else return false;
    }
  }

  /** inlined: const 패턴을 펼친 조각이라 식 본문 인라인(매개변수 이름 바꾸기) 대상이 아닙니다. */
  private hole(node: N, inlined = false): Syn {
    const n = unwrap(node);
    if (n.type === 'Identifier' && !this.refs.get(n)) {
      if (n.name === 'undefined') return { k: 'lit', v: undefined };
      if (n.name === 'NaN') return { k: 'lit', v: NaN };
      if (n.name === 'Infinity') return { k: 'lit', v: Infinity };
    }
    const id = this.next++;
    this.holes.set(id, { start: node.start, end: node.end, expr: true });
    this.holeNodes.set(id, node);
    const fn = isFunction(n) && (n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression') ? this.fnFacts(n) : undefined;
    if (fn && !inlined) this.fnNodes.set(id, n);
    let kind: ValueKind | undefined;
    const self = this;
    const facts: HoleFacts = {
      pure: isPure(node),
      fn,
      loc: this.loc(node.start),
      get hasAwaitOrYield() {
        return !isFunction(n) && hasAwaitOrYield(node);
      },
      get valueKind() {
        return (kind ??= self.typeOf(node));
      },
    };
    return { k: 'hole', id, facts };
  }

  private fnFacts(fn: N): FnFacts {
    const bodyId = this.next++;
    const original = fn.body.type === 'BlockStatement';
    const converted = !original && this.blockBodies.has(fn.body.start);
    const block = original || converted;
    // 블록 본문은 중괄호 안쪽만, 식 본문은 식 전체를 씁니다. 안쪽 컴파일이 블록으로 바꾼 본문은 그 블록을 통째로 씁니다.
    this.holes.set(bodyId, original ? { start: fn.body.start + 1, end: fn.body.end - 1, expr: false } : { start: fn.body.start, end: fn.body.end, expr: !converted });
    return {
      arrow: fn.type === 'ArrowFunctionExpression',
      async: !!fn.async,
      generator: !!fn.generator,
      params: fn.params.map((p: N) => this.paramOf(p)),
      body: { kind: block ? 'block' : 'expr', hole: bodyId, hasVar: original && (hasVar(fn.body) || fn.body.body.some((s: N) => s.type === 'ExpressionStatement' && s.directive)) },
      closed: this.isClosed(fn),
    };
  }

  private paramOf(p: N): Param {
    if (p.type === 'Identifier') return p.optional ? { k: 'complex' } : { k: 'id', name: p.name, text: p.name };
    if (p.type === 'ObjectPattern') {
      const simple = p.properties.every((q: N) => q.type === 'Property' && !q.computed && propKey(q) !== null && q.value.type === 'Identifier');
      return {
        k: 'obj',
        props: simple ? p.properties.map((q: N) => ({ key: propKey(q)!, local: q.value.name })) : null,
        text: this.withoutType(p),
      };
    }
    if (p.type === 'ArrayPattern') {
      const simple = p.elements.every((e: N) => e === null || e.type === 'Identifier');
      return { k: 'arr', elems: simple ? p.elements.map((e: N) => (e ? e.name : null)) : null, text: this.withoutType(p) };
    }
    return { k: 'complex' };
  }

  private withoutType(p: N): string {
    return p.typeAnnotation ? this.code.slice(p.start, p.typeAnnotation.start).trimEnd() : this.code.slice(p.start, p.end);
  }

  /** 함수 밖 지역 바인딩·this·arguments 를 쓰지 않으면 모듈 최상위로 옮길 수 있습니다. */
  private isClosed(fn: N): boolean {
    const scope = this.sm.acquire(fn);
    if (!scope) return false;
    for (const r of scope.through) {
      const v = r.resolved;
      if (!v) continue;
      if (v.scope.type !== 'module' && v.scope.type !== 'global') return false;
    }
    if (fn.type === 'ArrowFunctionExpression') {
      let usesThis = false;
      walk(fn.body, (node) => {
        if (node.type === 'ThisExpression' || node.type === 'Super' || node.type === 'MetaProperty') usesThis = true;
      }, (node) => node.type === 'FunctionExpression' || node.type === 'FunctionDeclaration');
      if (usesThis) return false;
    }
    return true;
  }

  private typeOf(node: N): ValueKind {
    if (!this.options.typeProvider) throw new PattyError('PATTY002', '동적 패턴을 풀려면 타입 정보가 필요합니다(typeProvider 없음).', this.loc(node.start));
    if (!this.provider) {
      this.provider = this.options.typeProvider();
      this.provider.setFile(this.file, this.code);
    }
    return this.provider.valueKind(this.file, node.start, node.end);
  }

  // ── 자리 판정과 출력 ──────────────────────────────────────────

  private positionOf(terminal: N): Position {
    const parent = this.parents.get(terminal);
    if (parent?.type === 'ReturnStatement') return 'return';
    if (parent?.type === 'ArrowFunctionExpression' && parent.body === terminal) return 'return';
    if (parent?.type === 'ExpressionStatement') return 'statement';
    if (parent?.type === 'VariableDeclarator' && parent.init === terminal) {
      const decl = this.parents.get(parent);
      const host = this.parents.get(decl);
      const target = host?.type === 'ExportNamedDeclaration' ? host : decl;
      if (decl.declarations.length === 1 && isStatementList(this.parents.get(target), target)) return 'assign';
    }
    return 'expression';
  }

  private emit(terminal: N, position: Position, code: string, resultVar?: string): void {
    const parent = this.parents.get(terminal);
    switch (position) {
      case 'expression':
        this.edit(terminal.start, terminal.end, `(${code})`);
        return;
      case 'return':
        if (parent.type === 'ArrowFunctionExpression') {
          this.edit(parent.body.start, parent.body.end, `{\n${code}\n}`);
          this.blockBodies.add(parent.body.start);
        }
        else this.edit(parent.start, parent.end, `{\n${code}\n}`);
        return;
      case 'statement':
        this.edit(parent.start, parent.end, code);
        return;
      case 'assign': {
        const decl = this.parents.get(parent);
        const host = this.parents.get(decl);
        const target = host?.type === 'ExportNamedDeclaration' ? host : decl;
        this.edit(target.start, target.start, `${code}\n`, 'before');
        this.edit(terminal.start, terminal.end, resultVar!);
      }
    }
  }

  /** Babel 프런트엔드와 같은 규칙: match 를 둘러싼 가장 가까운 함수 안의 문장 앞. 없으면 null(IIFE). */
  private tempAnchor(terminal: N): { kind: 'stmt' | 'wrap' | 'arrow'; node: N } | null {
    const fn = this.functionOf(terminal);
    const stmt = this.statementOf(terminal);
    if (stmt && this.functionOf(stmt) === fn) {
      let anchor = stmt;
      while (this.parents.get(anchor)?.type === 'LabeledStatement') anchor = this.parents.get(anchor);
      return { kind: isStatementList(this.parents.get(anchor), anchor) ? 'stmt' : 'wrap', node: anchor };
    }
    if (fn?.type === 'ArrowFunctionExpression' && fn.body.type !== 'BlockStatement') return { kind: 'arrow', node: fn };
    return null;
  }

  private declareTemps(anchor: { kind: 'stmt' | 'wrap' | 'arrow'; node: N }, temps: string[]): void {
    const decl = `let ${temps.join(', ')};`;
    const n = anchor.node;
    if (anchor.kind === 'stmt') this.edit(n.start, n.start, `${decl}\n`, 'before');
    else if (anchor.kind === 'wrap') {
      this.edit(n.start, n.start, `{ ${decl}\n`, 'before');
      this.edit(n.end, n.end, `\n}`, 'after');
    } else {
      this.edit(n.body.start, n.body.start, `{ ${decl}\nreturn `, 'before');
      this.edit(n.body.end, n.body.end, `;\n}`, 'after');
      this.blockBodies.add(n.body.start);
    }
  }

  private renameParam(fnHole: number, name: string): string {
    const fn = this.fnNodes.get(fnHole);
    const scope = fn && this.sm.acquire(fn);
    const v = scope?.set.get(name);
    if (!v) throw new Error(`patty: 매개변수 ${name} 을 찾지 못했습니다`);
    const next = this.fresh(name);
    for (const r of v.references) {
      const id = r.identifier;
      const parent = this.parents.get(id);
      // 단축 속성 { by } 는 키를 남기고 값만 바꿉니다.
      if (parent?.type === 'Property' && parent.shorthand && parent.value === id) this.edit(id.start, id.end, `${name}: ${next}`);
      else this.edit(id.start, id.end, next);
    }
    return next;
  }

  // ── 도움 ─────────────────────────────────────────────────────

  private fresh(hint: string): string {
    const base = `_${hint.replace(/^_+/, '').replace(/[^\w$]/g, '_')}`;
    let name = base;
    for (let i = 2; this.names.has(name); i++) name = `${base}${i}`;
    this.names.add(name);
    return name;
  }

  private depth(node: N): number {
    let d = 0;
    for (let p = this.parents.get(node); p; p = this.parents.get(p)) d++;
    return d;
  }

  /**
   * 노드를 품는 가장 가까운 문장입니다. 문장 목록이나 문장 하나 자리(if·반복문 본문, 라벨 본문)에 놓인 것만 셉니다.
   * for 머리의 변수 선언이나 export 안의 선언은 건너뛰고 그 바깥 문장을 씁니다(앞에 다른 문장을 넣을 수 없음).
   */
  private statementOf(node: N): N | undefined {
    for (let c = node, p = this.parents.get(node); p; c = p, p = this.parents.get(p)) {
      if (isStatementNode(c) && (isStatementList(p, c) || isStatementSlot(p, c))) return c;
    }
    return undefined;
  }

  private functionOf(node: N): N | undefined {
    for (let p = this.parents.get(node); p; p = this.parents.get(p)) if (isFunction(p)) return p;
    return undefined;
  }

  private loc(offset: number): Loc {
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { file: this.file, line: lo + 1, column: offset - this.lineStarts[lo]! + 1 };
  }

  private fail(node: N, e: PattyError): Error {
    const at = e.diagnostic.loc ?? this.loc(node.start);
    const line = this.code.split('\n')[at.line - 1] ?? '';
    const frame = `> ${at.line} | ${line}\n  ${' '.repeat(String(at.line).length)} | ${' '.repeat(at.column - 1)}^`;
    return new PattyOxcError(`${at.file}:${at.line}:${at.column} [patty] ${formatDiagnostic({ ...e.diagnostic, loc: undefined })}\n${frame}`);
  }
}

// ── AST 도움 함수 ───────────────────────────────────────────────

function walk(node: N, visit: (node: N, parent: N | undefined) => void, skip?: (node: N) => boolean, parent?: N): void {
  if (!node || typeof node.type !== 'string') return;
  visit(node, parent);
  if (skip?.(node)) return;
  for (const key in node) {
    if (key === 'parent' || key === 'range' || key === 'loc') continue;
    const v = node[key];
    if (Array.isArray(v)) for (const c of v) { if (c && typeof c.type === 'string') walk(c, visit, skip, node); }
    else if (v && typeof v.type === 'string') walk(v, visit, skip, node);
  }
}

/**
 * 편집이 범위 안에 있는지입니다. 앞 삽입은 그 자리에서 시작하는 노드에, 뒤 삽입은 그 자리에서 끝나는 노드에 붙습니다.
 */
function inRange(e: Edit, start: number, end: number): boolean {
  if (e.kind === 'replace') return start <= e.start && e.end <= end;
  if (e.kind === 'before') return start <= e.start && e.start < end;
  return start < e.start && e.start <= end;
}

/**
 * 바꾸기 편집 o 가 편집 e 를 품는지입니다(o 의 구멍을 그릴 때 e 가 적용됨).
 * 삽입은 o 의 안쪽(양 끝 제외)에 있을 때만 품습니다. 끝자리 삽입은 o 바깥에 붙습니다
 * (예: import 정리 편집이 파일 0 자리에서 시작해도 0 자리에 넣은 import 는 살아남아야 함).
 */
function covers(o: Edit, e: Edit): boolean {
  if (e.kind === 'replace') return o.start <= e.start && e.end <= o.end && (o.start !== e.start || o.end !== e.end);
  return o.start < e.start && e.start < o.end;
}

/** 같은 자리: 뒤 삽입(앞 노드에 붙음) → 앞 삽입 → 바꾸기. 같은 종류끼리는 만든 순서입니다. */
function order(e: Edit): number {
  return e.kind === 'after' ? 0 : e.kind === 'before' ? 1 : 2;
}

function isFunction(n: N): boolean {
  return n?.type === 'ArrowFunctionExpression' || n?.type === 'FunctionExpression' || n?.type === 'FunctionDeclaration';
}

function isStatementNode(n: N): boolean {
  return /(Statement|Declaration)$/.test(n.type) && !n.type.startsWith('TS');
}

function isStatementSlot(parent: N, child: N): boolean {
  switch (parent.type) {
    case 'IfStatement': return parent.consequent === child || parent.alternate === child;
    case 'ForStatement': case 'ForInStatement': case 'ForOfStatement': case 'WhileStatement': case 'DoWhileStatement': case 'LabeledStatement': case 'WithStatement':
      return parent.body === child;
    default: return false;
  }
}

function isStatementList(parent: N, child: N): boolean {
  if (!parent) return false;
  if (parent.type === 'Program' || parent.type === 'BlockStatement' || parent.type === 'StaticBlock') return parent.body.includes(child);
  if (parent.type === 'SwitchCase') return parent.consequent.includes(child);
  return false;
}

function unwrap(n: N): N {
  while (n && WRAPPERS.has(n.type)) n = n.expression;
  return n;
}

function literalSyn(node: N): Syn | null {
  const n = node && unwrap(node);
  if (!n) return null;
  if (n.type === 'Literal' && !n.regex) {
    if (n.bigint !== undefined && n.bigint !== null) return { k: 'lit', v: BigInt(n.bigint) };
    return { k: 'lit', v: n.value };
  }
  if (n.type === 'TemplateLiteral' && n.expressions.length === 0) return { k: 'lit', v: n.quasis[0].value.cooked ?? '' };
  if (n.type === 'UnaryExpression' && n.operator === '-' && n.argument.type === 'Literal') {
    if (n.argument.bigint != null) return { k: 'lit', v: -BigInt(n.argument.bigint) };
    if (typeof n.argument.value === 'number') return { k: 'lit', v: -n.argument.value };
  }
  return null;
}

function propKey(p: N): string | null {
  const k = p.key;
  if (!p.computed && k.type === 'Identifier') return k.name;
  if (k.type === 'Literal' && (typeof k.value === 'string' || typeof k.value === 'number')) return String(k.value);
  return null;
}

function blocksInline(s: Syn): boolean {
  switch (s.k) {
    case 'unsupported': return !s.whole;
    case 'obj': return s.props.some((p) => blocksInline(p.value));
    case 'arr': return s.items.some(blocksInline);
    case 'spread': return blocksInline(s.arg);
    case 'member': return blocksInline(s.obj);
    case 'call': return blocksInline(s.callee) || s.args.some(blocksInline);
    default: return false;
  }
}

/** 스코프에서 위로 올라가며 이름을 찾습니다(전역에 없으면 null). */
function resolveName(scope: Scope | null, name: string): Variable | null {
  for (let s = scope; s; s = s.upper) {
    const v = s.set.get(name);
    if (v) return v;
  }
  return null;
}

function isPure(node: N): boolean {
  const n = unwrap(node);
  switch (n.type) {
    case 'Identifier': case 'ThisExpression': case 'Literal': case 'ArrowFunctionExpression': case 'FunctionExpression': return true;
    case 'TemplateLiteral': return n.expressions.every(isPure);
    case 'MemberExpression': return isPure(n.object) && (!n.computed || n.property.type === 'Literal');
    case 'UnaryExpression': return ['-', '+', '!', 'void', 'typeof', '~'].includes(n.operator) && isPure(n.argument);
    default: return false;
  }
}

function hasVar(body: N): boolean {
  let found = false;
  walk(body, (n) => { if (n.type === 'VariableDeclaration' && n.kind === 'var') found = true; }, (n) => isFunction(n) && n !== body);
  return found;
}

function hasAwaitOrYield(node: N): boolean {
  let found = false;
  walk(node, (n) => { if (n.type === 'AwaitExpression' || n.type === 'YieldExpression') found = true; }, (n) => isFunction(n));
  return found;
}

export type { Scope };
