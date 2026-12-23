/**
 * @justive/patty-babel — ts-pattern 의 match 사슬을 컴파일하는 Babel 플러그인입니다.
 *
 * 하는 일은 인식과 출력뿐입니다.
 * 1. ts-pattern import 를 추적해 `match(x).with(...)...exhaustive()` 사슬을 찾습니다.
 * 2. 사슬을 코어의 MatchSite 로 옮깁니다. 원본 조각은 번호 붙은 구멍으로 넘깁니다.
 * 3. 코어 출력을 파싱해 구멍 자리에 원본 노드를 다시 끼우고, 사슬 자리를 바꿉니다.
 *
 * TypeScript 타입 표기를 지우기 전에(preset-typescript 보다 먼저) 실행해야 타입 정보를 쓸 수 있습니다.
 */
import type { NodePath, PluginObject, PluginPass } from '@babel/core';
import { parse, parseExpression } from '@babel/parser';
import * as t from '@babel/types';
import { generate } from '@babel/generator';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  type Arm, compileIsMatching, compileMatch, formatDiagnostic, type FnFacts, type HoleFacts, type Loc, type MatchSite, type Param,
  PattyError, type Position, type Syn, type Terminal, type ValueKind, type Whole,
} from '@justive/patty-core';
import { createTypeProvider, type TypeProvider } from '@justive/patty-types';

export interface PattyBabelOptions {
  /** tsconfig.json 경로입니다. 없으면 파일 위치에서 위로 찾습니다. */
  tsconfig?: string;
  /** 타입 제공자를 직접 줍니다(시험·여러 프런트엔드가 공유할 때). */
  typeProvider?: TypeProvider;
}

/** 파일별 결과입니다. `file.metadata.patty` 에 남깁니다. */
export interface PattyFileReport {
  compiled: number;
  ignored: Loc[];
  /** @justive/patty-runtime 으로 맞추는 런타임 값 패턴의 위치입니다. */
  runtime: Loc[];
}

const IGNORE = /(^|\s)patty-ignore(\s|$)/;
const HOLE = /^__patty_hole_(\d+)__$/;
const BODY = /^__patty_body_(\d+)__$/;

const providers = new Map<string, TypeProvider>();

export default function pattyBabel(_api: unknown, options: PattyBabelOptions = {}): PluginObject<PluginPass> {
  return {
    name: 'patty',
    visitor: {
      Program(program, state) {
        const file = state.filename ?? resolve('input.ts');
        const code = state.file.code;
        const report: PattyFileReport = { compiled: 0, ignored: [], runtime: [] };
        (state.file.metadata as Record<string, unknown>).patty = report;

        const imports = findImports(program);
        if (!imports) return;

        // 타입 제공자는 동적 패턴을 처음 만날 때 만듭니다.
        let provider: TypeProvider | undefined;
        const typeOf = (node: t.Node): ValueKind => {
          if (node.start == null || node.end == null) return 'unknown';
          if (!provider) {
            provider = options.typeProvider ?? providerFor(options.tsconfig ?? findTsconfig(file));
            provider.setFile(file, code);
          }
          return provider.valueKind(file, node.start, node.end);
        };

        const roots: { path: NodePath<t.CallExpression>; depth: number; kind: 'match' | 'isMatching' }[] = [];
        program.traverse({
          CallExpression(p) {
            const callee = p.get('callee');
            if (isImported(callee, imports, 'match')) roots.push({ path: p, depth: p.getAncestry().length, kind: 'match' });
            else if (isImported(callee, imports, 'isMatching')) roots.push({ path: p, depth: p.getAncestry().length, kind: 'isMatching' });
          },
        });
        // 바깥 사슬의 핸들러 안에 있는 사슬을 먼저 바꿉니다.
        roots.sort((a, b) => b.depth - a.depth);

        const ctx: Ctx = { program, imports, file, typeOf, holes: new Map(), next: 0, neName: undefined, frames: new Map(), fnPaths: new Map(), runtimeNames: new Map(), report };
        for (const { path, kind } of roots) {
          if (path.removed || !path.node) continue;
          if (kind === 'isMatching') {
            if (hasIgnore(path.node) || hasIgnore(path.getStatementParent()?.node ?? path.node)) {
              report.ignored.push(locOf(path.node, file)!);
              continue;
            }
            compileIsMatchingCall(path, ctx);
            report.compiled++;
            continue;
          }
          const chain = readChain(path, ctx);
          if (chain.ignored) {
            report.ignored.push(locOf(chain.terminal.node, file)!);
            continue;
          }
          compileChain(chain, ctx);
          report.compiled++;
        }
        pruneImports(program, imports);
      },
    },
  };
}

// ── import 추적 ─────────────────────────────────────────────────

interface Imports {
  decls: NodePath<t.ImportDeclaration>[];
  /** 지역 이름 → ts-pattern export 이름 */
  named: Map<string, string>;
  namespaces: Set<string>;
}

function findImports(program: NodePath<t.Program>): Imports | null {
  const imp: Imports = { decls: [], named: new Map(), namespaces: new Set() };
  for (const stmt of program.get('body')) {
    if (!stmt.isImportDeclaration() || stmt.node.source.value !== 'ts-pattern' || stmt.node.importKind === 'type') continue;
    imp.decls.push(stmt);
    for (const s of stmt.node.specifiers) {
      if (t.isImportNamespaceSpecifier(s)) imp.namespaces.add(s.local.name);
      else if (t.isImportSpecifier(s) && s.importKind !== 'type') {
        const exported = t.isIdentifier(s.imported) ? s.imported.name : s.imported.value;
        // ts-pattern 은 P 를 Pattern 이라는 이름으로도 내보냅니다.
        imp.named.set(s.local.name, exported === 'Pattern' ? 'P' : exported);
      }
    }
  }
  return imp.decls.length ? imp : null;
}

/** path 가 ts-pattern 의 `name` export 를 가리키는지(지역 이름이 가려지지 않았는지까지) 봅니다. */
function isImported(path: NodePath, imp: Imports, name: string): boolean {
  const node = path.node;
  if (t.isIdentifier(node)) {
    if (imp.named.get(node.name) !== name) return false;
    return path.scope.getBinding(node.name)?.kind === 'module';
  }
  if (t.isMemberExpression(node) && !node.computed && t.isIdentifier(node.object) && t.isIdentifier(node.property)) {
    const prop = node.property.name === 'Pattern' ? 'P' : node.property.name;
    return prop === name && imp.namespaces.has(node.object.name) && path.scope.getBinding(node.object.name)?.kind === 'module';
  }
  return false;
}

function pruneImports(program: NodePath<t.Program>, imp: Imports): void {
  program.scope.crawl();
  for (const decl of imp.decls) {
    for (const spec of decl.get('specifiers')) {
      const local = spec.node.local.name;
      const exported = imp.named.get(local);
      if ((exported === 'match' || exported === 'P' || exported === 'isMatching' || imp.namespaces.has(local)) && !program.scope.getBinding(local)?.referenced) spec.remove();
    }
    if (decl.node.specifiers.length === 0) decl.remove();
  }
}

// ── 사슬 읽기 ───────────────────────────────────────────────────

interface Ctx {
  program: NodePath<t.Program>;
  imports: Imports;
  file: string;
  typeOf(node: t.Node): ValueKind;
  holes: Map<number, t.Node>;
  next: number;
  neName: string | undefined;
  /** 진단 위치 → 코드 프레임을 만들 경로 */
  frames: Map<string, NodePath>;
  /** 함수 리터럴 구멍 → 그 함수 경로(식 자리 인라인 때 매개변수 이름을 바꿈) */
  fnPaths: Map<number, NodePath<t.Function>>;
  runtimeNames: Map<string, string>;
  report: PattyFileReport;
}

interface Chain {
  match: NodePath<t.CallExpression>;
  terminal: NodePath<t.CallExpression>;
  steps: { method: string; args: NodePath[] }[];
  ignored: boolean;
}

const PASS = new Set(['returnType', 'narrow']);

function readChain(matchPath: NodePath<t.CallExpression>, ctx: Ctx): Chain {
  // patty-ignore 는 사슬을 읽기 전에 봅니다(풀 수 없는 사슬에서 나는 에러도 피할 수 있게).
  if (ignoredChain(matchPath, ctx)) return { match: matchPath, terminal: matchPath, steps: [], ignored: true };
  const steps: Chain['steps'] = [];
  let cur: NodePath = matchPath;
  for (;;) {
    const member: NodePath | null = cur.parentPath;
    const call: NodePath | null | undefined = member?.parentPath;
    if (!member?.isMemberExpression() || member.node.object !== cur.node || member.node.computed || !t.isIdentifier(member.node.property) || !call?.isCallExpression() || call.node.callee !== member.node) {
      // 종결 메서드 없이 문장으로 끝난 사슬은 값을 버리므로, 맞는 핸들러만 부르면 됩니다.
      if (steps.length > 0 && member?.isExpressionStatement()) break;
      throw frameError(cur, new PattyError('PATTY001', 'match 사슬이 .exhaustive()·.otherwise()·.run() 으로 끝나는 한 식이어야 합니다.'));
    }
    const method = member.node.property.name;
    const args = call.get('arguments') as NodePath[];
    if (args.some((a) => a.isSpreadElement())) throw frameError(call, new PattyError('PATTY003', `.${method}() 에 스프레드 인자를 쓸 수 없습니다.`));
    cur = call;
    if (PASS.has(method)) continue;
    steps.push({ method, args });
    if (method === 'exhaustive' || method === 'otherwise' || method === 'run') break;
    if (method !== 'with' && method !== 'when') throw frameError(call, new PattyError('PATTY005', `지원하지 않는 메서드 .${method}() 입니다.`));
  }
  return { match: matchPath, terminal: cur as NodePath<t.CallExpression>, steps, ignored: false };
}

/**
 * 사슬 바로 앞, 또는 사슬을 품은 문장 앞에 patty-ignore 주석이 있는지입니다.
 * Babel 은 주석을 그 자리에서 시작하는 가장 바깥 노드에 붙이므로 사슬의 바깥 호출들까지 봅니다.
 * 문장 주석은 그 문장의 가장 바깥 사슬에만 적용합니다.
 */
function ignoredChain(matchPath: NodePath, ctx: Ctx): boolean {
  let cur: NodePath = matchPath;
  for (;;) {
    if (hasIgnore(cur.node)) return true;
    const member = cur.parentPath;
    const call = member?.parentPath;
    if (member?.isMemberExpression() && member.node.object === cur.node && call?.isCallExpression() && call.node.callee === member.node) cur = call;
    else break;
  }
  const stmt = cur.getStatementParent();
  return !!stmt && hasIgnore(stmt.node) && !nestedChainBetween(stmt, cur, ctx);
}

function hasIgnore(node: t.Node): boolean {
  return !!node.leadingComments?.some((c) => IGNORE.test(c.value.trim()));
}

/** 문장 주석은 그 문장의 가장 바깥 사슬들에만 적용합니다(다른 match 의 핸들러·패턴 안 사슬까지 건너뛰지 않음). */
function nestedChainBetween(stmt: NodePath, terminal: NodePath, ctx: Ctx): boolean {
  for (let p: NodePath | null = terminal.parentPath; p && p !== stmt; p = p.parentPath) {
    if (p.isCallExpression() && isImported(p.get('callee'), ctx.imports, 'match')) return true;
  }
  return false;
}

// ── MatchSite 만들기 ────────────────────────────────────────────

function compileChain(chain: Chain, ctx: Ctx): void {
  const { match, terminal } = chain;
  const position = positionOf(terminal);
  try {
    const args = match.get('arguments') as NodePath[];
    if (args.length !== 1) throw new PattyError('PATTY005', 'match() 는 인자를 하나 받습니다.');
    const arms: Arm[] = [];
    let term: Terminal | undefined;
    for (const { method, args: a } of chain.steps) {
      if (method === 'with') arms.push(withArm(a, ctx));
      else if (method === 'when') arms.push({ k: 'when', pred: hole(a[0]!, ctx), handler: hole(a[1]!, ctx), loc: locOf(a[0]?.node, ctx.file) });
      else if (method === 'otherwise') term = { k: 'otherwise', handler: hole(a[0]!, ctx) };
      else if (method === 'exhaustive') term = a[0] ? { k: 'exhaustive', handler: hole(a[0], ctx) } : { k: 'exhaustive' };
      else term = { k: 'run' };
    }
    const site: MatchSite = { input: inputSyn(args[0]!, ctx), arms, terminal: term ?? { k: 'none' }, position, loc: locOf(terminal.node, ctx.file) };
    const anchor = position === 'expression' ? tempAnchor(terminal) : null;
    const out = compileMatch(site, {
      fresh: (hint) => terminal.scope.generateUid(hint),
      nonExhaustiveError: () => nonExhaustiveName(ctx),
      runtime: (name) => runtimeName(ctx, name),
      exprTemps: !!anchor,
      renameParam: (id, name) => {
        const fn = ctx.fnPaths.get(id)!;
        const next = terminal.scope.generateUid(name);
        fn.scope.rename(name, next);
        return next;
      },
    });
    ctx.report.runtime.push(...(out.runtime ?? []));
    splice(terminal, position, out.code, out.resultVar, ctx);
    // 사슬을 바꾼 뒤에 선언합니다(화살표 식 본문을 블록으로 먼저 바꾸면 사슬 경로가 무효가 됨).
    if (anchor && out.temps?.length) declareTemps(anchor, out.temps);
    if (out.hoisted.length) hoist(out.hoisted.join('\n'), ctx);
  } catch (e) {
    if (e instanceof PattyError) {
      const at = e.diagnostic.loc ? ctx.frames.get(key(e.diagnostic.loc)) : undefined;
      throw frameError(at ?? match, e);
    }
    throw e;
  }
}

function compileIsMatchingCall(call: NodePath<t.CallExpression>, ctx: Ctx): void {
  try {
    const args = call.get('arguments') as NodePath[];
    if (args.some((a) => a.isSpreadElement())) throw new PattyError('PATTY003', 'isMatching() 에 스프레드 인자를 쓸 수 없습니다.');
    if (args.length !== 1 && args.length !== 2) throw new PattyError('PATTY005', 'isMatching() 은 인자를 하나나 둘 받습니다.');
    const out = compileIsMatching(patternSyn(args[0]!, ctx), args[1] ? hole(args[1], ctx) : null, {
      fresh: (hint) => call.scope.generateUid(hint),
      nonExhaustiveError: () => nonExhaustiveName(ctx),
      runtime: (name) => runtimeName(ctx, name),
    }, locOf(call.node, ctx.file));
    ctx.report.runtime.push(...(out.runtime ?? []));
    call.replaceWith(fill(parseExpression(out.code), ctx));
    if (out.hoisted.length) hoist(out.hoisted.join('\n'), ctx);
  } catch (e) {
    if (e instanceof PattyError) {
      const at = e.diagnostic.loc ? ctx.frames.get(key(e.diagnostic.loc)) : undefined;
      throw frameError(at ?? call, e);
    }
    throw e;
  }
}

function withArm(args: NodePath[], ctx: Ctx): Arm {
  if (args.length < 2) throw new PattyError('PATTY005', '.with() 에는 패턴과 핸들러가 필요합니다.');
  const handler = args[args.length - 1]!;
  const loc = locOf(args[0]!.node, ctx.file);
  // ts-pattern: 인자가 셋이고 가운데가 함수면 가드, 아니면 앞의 것들이 모두 패턴입니다.
  if (args.length === 3 && isFunctionValue(args[1]!, ctx)) {
    return { k: 'with', patterns: [patternSyn(args[0]!, ctx)], guard: hole(args[1]!, ctx), handler: hole(handler, ctx), loc };
  }
  return { k: 'with', patterns: args.slice(0, -1).map((a) => patternSyn(a, ctx)), handler: hole(handler, ctx), loc };
}

function isFunctionValue(p: NodePath, ctx: Ctx): boolean {
  const n = unwrap(p.node);
  if (t.isArrowFunctionExpression(n) || t.isFunctionExpression(n)) return true;
  if (t.isObjectExpression(n) || t.isArrayExpression(n) || t.isLiteral(n) || isPRooted(p, ctx)) return false;
  return ctx.typeOf(p.node) === 'function';
}

function inputSyn(p: NodePath, ctx: Ctx): Syn {
  const n = unwrap(p.node);
  if (t.isArrayExpression(n) && n.elements.every((e) => e && !t.isSpreadElement(e))) {
    const inner = unwrapPath(p) as NodePath<t.ArrayExpression>;
    return { k: 'arr', items: (inner.get('elements') as NodePath[]).map((e) => literalSyn(e.node) ?? hole(e, ctx)) };
  }
  return hole(p, ctx);
}

/** 같은 모듈의 const 패턴을 펼치는 중이면, 그 패턴을 쓰는 자리입니다. */
type Inline = { use: NodePath; seen: Set<t.Node> } | null;

/** 패턴 자리의 식을 Syn 으로 옮깁니다. P 해석은 코어가 합니다. */
function patternSyn(p: NodePath, ctx: Ctx, inl: Inline = null): Syn {
  const node = unwrap(p.node);
  const inner = unwrapPath(p);
  const lit = literalSyn(node);
  if (lit) return lit;
  if (t.isObjectExpression(node)) {
    const props: Extract<Syn, { k: 'obj' }>['props'] = [];
    const whole = wholeOf(p, ctx, inl);
    for (const prop of (inner as NodePath<t.ObjectExpression>).get('properties')) {
      const pn = prop.node;
      // { ...pat } 의 pat 이 펼칠 수 있는 const 객체 패턴이면 그 속성을 그 자리에 넣습니다(뒤 키가 앞 키를 덮음 — 코어가 처리).
      if (prop.isSpreadElement()) {
        const spread = constPattern(prop.get('argument') as NodePath, ctx, inl);
        if (spread?.k === 'obj') { props.push(...spread.props); continue; }
        return { k: 'unsupported', what: '객체 패턴의 스프레드', loc: locOf(pn, ctx.file), whole };
      }
      if (!t.isObjectProperty(pn)) return { k: 'unsupported', what: '객체 패턴의 메서드', loc: locOf(pn, ctx.file) };
      const k = propKey(pn);
      let key: string | { hole: number; facts: HoleFacts };
      if (k !== null) key = k;
      else {
        const kh = inl ? inlineHole(prop.get('key') as NodePath, ctx, inl) : hole(prop.get('key') as NodePath, ctx);
        if (kh.k !== 'hole') return { k: 'unsupported', what: '객체 패턴의 계산된 키', loc: locOf(pn, ctx.file) };
        key = { hole: kh.id, facts: kh.facts };
      }
      props.push({ key, value: patternSyn(prop.get('value') as NodePath, ctx, inl) });
    }
    return { k: 'obj', props, whole };
  }
  if (t.isArrayExpression(node)) {
    const items: Syn[] = [];
    for (const el of (inner as NodePath<t.ArrayExpression>).get('elements')) {
      if (!el.node) return { k: 'unsupported', what: '배열 패턴의 빈 자리', loc: locOf(node, ctx.file) };
      items.push(el.isSpreadElement() ? { k: 'spread', arg: patternSyn(el.get('argument'), ctx, inl) } : patternSyn(el, ctx, inl));
    }
    return { k: 'arr', items, whole: wholeOf(p, ctx, inl) };
  }
  if (isPRooted(inner, ctx)) return pSyn(inner, ctx, inl);
  // 같은 모듈의 const 패턴은 펼칩니다. 안의 원본 조각은 쓰는 자리로 옮겨도 뜻이 같을 때만 복사해 씁니다(inlineHole).
  if (t.isIdentifier(node)) {
    const binding = inner.scope.getBinding(node.name);
    if (binding?.kind === 'const' && binding.path.isVariableDeclarator() && !inl?.seen.has(binding.path.node)) {
      const init = binding.path.get('init');
      if (init.node) {
        const next: Inline = { use: inl?.use ?? inner, seen: new Set([...(inl?.seen ?? []), binding.path.node]) };
        const syn = patternSyn(init as NodePath, ctx, next);
        if (!blocksInline(syn)) return syn;
      }
    }
  }
  if (inl) return inlineHole(p, ctx, inl);
  return hole(p, ctx);
}

/**
 * const 패턴을 펼칠 때의 원본 조각입니다. 정의 자리의 조각을 쓰는 자리로 옮겨도 뜻이 같아야 합니다:
 * - 함수 리터럴: 함수 밖 변수가 쓰는 자리에서도 같은 바인딩이어야 합니다(호출 때 읽으므로 재대입은 상관없음).
 * - 그 밖의 순수 식: 쓰는 변수가 다시 대입되지 않고(정의 때 값 = 쓸 때 값), 쓰는 자리에서도 같은 바인딩이어야 합니다.
 * 아니면 펼치지 않습니다(그러면 그 이름을 동적 패턴으로 봅니다).
 */
function inlineHole(p: NodePath, ctx: Ctx, inl: NonNullable<Inline>): Syn {
  const g = globalLiteral(p);
  if (g) return g;
  const inner = unwrapPath(p);
  const fn = inner.isArrowFunctionExpression() || inner.isFunctionExpression();
  if (!fn && !isPure(p.node)) return { k: 'unsupported', what: '부작용 있는 조각' };
  const sameFunction = p.getFunctionParent() === inl.use.getFunctionParent();
  let safe = true;
  const check = (q: NodePath) => {
    const name = (q.node as t.Identifier).name;
    const b = q.scope.getBinding(name);
    if (fn && b && isWithin(b.scope.path, inner)) return;
    if (inl.use.scope.getBinding(name) !== b) safe = false;
    else if (!fn && b && !b.constant) safe = false;
  };
  if (inner.isIdentifier()) check(inner);
  inner.traverse({
    ReferencedIdentifier(q) { check(q as NodePath); },
    ThisExpression(q) { if (!sameFunction && !q.findParent((f) => f.isFunction() && !f.isArrowFunctionExpression() && inner.isAncestor(f))) safe = false; },
    Super() { safe = false; },
    MetaProperty() { safe = false; },
  });
  if (!safe) return { k: 'unsupported', what: '옮기면 뜻이 달라지는 조각' };
  return hole(p, ctx, true);
}

/** 구문 전체를 담은 구멍(코어가 못 풀면 런타임 패턴으로 씀)입니다. 옮겨도 뜻이 같을 때만 만듭니다. */
function wholeOf(p: NodePath, ctx: Ctx, inl: Inline): Whole | undefined {
  const h = inl ? inlineHole(p, ctx, inl) : hole(p, ctx);
  return h.k === 'hole' ? { id: h.id, facts: h.facts } : undefined;
}

/** 식별자가 펼칠 수 있는 const 패턴(객체·배열 리터럴)이면 그 Syn 입니다. */
function constPattern(p: NodePath, ctx: Ctx, inl: Inline): Syn | null {
  const node = unwrap(p.node);
  if (!t.isIdentifier(node)) return null;
  const inner = unwrapPath(p);
  const binding = inner.scope.getBinding(node.name);
  if (binding?.kind !== 'const' || !binding.path.isVariableDeclarator() || inl?.seen.has(binding.path.node)) return null;
  const init = binding.path.get('init');
  const initNode = init.node && unwrap(init.node);
  if (!initNode || !(t.isObjectExpression(initNode) || t.isArrayExpression(initNode))) return null;
  const next: Inline = { use: inl?.use ?? inner, seen: new Set([...(inl?.seen ?? []), binding.path.node]) };
  const syn = patternSyn(init as NodePath, ctx, next);
  return blocksInline(syn) ? null : syn;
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

function pSyn(p: NodePath, ctx: Ctx, inlining: Inline): Syn {
  const n = p.node;
  if (t.isIdentifier(n)) return { k: 'P' };
  if (t.isMemberExpression(n)) {
    const obj = p.get('object') as NodePath;
    if (imported(obj, ctx, 'ns')) return { k: 'P' }; // ns.P
    const k = n.computed ? (t.isStringLiteral(n.property) ? n.property.value : null) : t.isIdentifier(n.property) ? n.property.name : null;
    if (k === null) return { k: 'unsupported', what: 'P 의 계산된 멤버', loc: locOf(n, ctx.file) };
    return { k: 'member', obj: pSyn(obj, ctx, inlining), prop: k };
  }
  if (t.isCallExpression(n)) {
    const whole = wholeOf(p, ctx, inlining);
    const args: Syn[] = [];
    for (const a of p.get('arguments') as NodePath[]) {
      if (!a.isSpreadElement()) { args.push(patternSyn(a, ctx, inlining)); continue; }
      // P.union(...XS) 의 XS 가 펼칠 수 있는 const 배열이면 원소를 인자로 넣습니다.
      const spread = constPattern(a.get('argument') as NodePath, ctx, inlining);
      if (spread?.k === 'arr' && !spread.items.some((i) => i.k === 'spread')) { args.push(...spread.items); continue; }
      return { k: 'unsupported', what: '인자 스프레드', loc: locOf(n, ctx.file), whole };
    }
    return { k: 'call', callee: pSyn(p.get('callee') as NodePath, ctx, inlining), args, whole };
  }
  return { k: 'unsupported', what: 'P 식', loc: locOf(n, ctx.file) };
}

function imported(p: NodePath, ctx: Ctx, what: 'ns'): boolean {
  return what === 'ns' && t.isMemberExpression(p.node) && isImported(p, ctx.imports, 'P');
}

/** 식이 ts-pattern 의 P 에서 시작하는 멤버·호출 사슬인지 봅니다. */
function isPRooted(p: NodePath, ctx: Ctx): boolean {
  let cur: NodePath = p;
  for (;;) {
    if (isImported(cur, ctx.imports, 'P')) return true;
    if (cur.isMemberExpression()) cur = cur.get('object');
    else if (cur.isCallExpression()) cur = cur.get('callee') as NodePath;
    else return false;
  }
}

function literalSyn(n: t.Node | null | undefined): Syn | null {
  n = n && unwrap(n);
  if (!n) return null;
  if (t.isStringLiteral(n)) return { k: 'lit', v: n.value };
  if (t.isNumericLiteral(n)) return { k: 'lit', v: n.value };
  if (t.isBooleanLiteral(n)) return { k: 'lit', v: n.value };
  if (t.isNullLiteral(n)) return { k: 'lit', v: null };
  if (t.isBigIntLiteral(n)) return { k: 'lit', v: BigInt(n.value) };
  if (t.isTemplateLiteral(n) && n.expressions.length === 0) return { k: 'lit', v: n.quasis[0]!.value.cooked ?? '' };
  if (t.isUnaryExpression(n) && n.operator === '-' && t.isNumericLiteral(n.argument)) return { k: 'lit', v: -n.argument.value };
  if (t.isUnaryExpression(n) && n.operator === '-' && t.isBigIntLiteral(n.argument)) return { k: 'lit', v: -BigInt(n.argument.value) };
  // undefined·NaN·Infinity 는 가려지지 않은 전역일 때만 리터럴로 봅니다(가려졌으면 구멍으로 처리되어 타입을 봅니다).
  return null;
}


/** 원본 조각을 구멍으로 등록합니다. clone 이면(const 패턴 펼치기) 정의 자리를 건드리지 않게 복사본을 씁니다. */
function hole(p: NodePath, ctx: Ctx, clone = false): Syn & { k: 'hole' } | Extract<Syn, { k: 'lit' }> {
  const node = p.node;
  const g = globalLiteral(p);
  if (g) return g as Extract<Syn, { k: 'lit' }>;
  const id = ctx.next++;
  const copy = clone ? t.cloneNode(node, true) : node;
  ctx.holes.set(id, copy);
  const loc = locOf(node, ctx.file);
  if (loc) ctx.frames.set(key(loc), p);
  const inner = unwrapPath(p);
  const fn = inner.isArrowFunctionExpression() || inner.isFunctionExpression() ? fnFacts(inner, ctx) : undefined;
  if (fn && !clone) ctx.fnPaths.set(id, inner as NodePath<t.Function>);
  if (fn && clone) ctx.holes.set(fn.body.hole, (unwrap(copy) as t.ArrowFunctionExpression | t.FunctionExpression).body);
  let kind: ValueKind | undefined;
  const facts: HoleFacts = {
    pure: isPure(node),
    fn,
    loc,
    get hasAwaitOrYield() {
      return hasAwaitOrYield(p);
    },
    get valueKind() {
      return (kind ??= ctx.typeOf(node));
    },
  };
  return { k: 'hole', id, facts };
}

/** 가려지지 않은 전역 undefined·NaN·Infinity 는 리터럴로 바꿉니다. */
function globalLiteral(p: NodePath): Extract<Syn, { k: 'lit' }> | null {
  const n = unwrap(p.node);
  if (!t.isIdentifier(n) || p.scope.hasBinding(n.name, { noGlobals: true })) return null;
  if (n.name === 'undefined') return { k: 'lit', v: undefined };
  if (n.name === 'NaN') return { k: 'lit', v: NaN };
  if (n.name === 'Infinity') return { k: 'lit', v: Infinity };
  return null;
}

function fnFacts(fn: NodePath<t.ArrowFunctionExpression | t.FunctionExpression>, ctx: Ctx): FnFacts {
  const node = fn.node;
  const params: Param[] = node.params.map((param) => paramOf(param));
  const bodyId = ctx.next++;
  ctx.holes.set(bodyId, node.body);
  const block = t.isBlockStatement(node.body);
  return {
    arrow: t.isArrowFunctionExpression(node),
    async: !!node.async,
    generator: !!node.generator,
    params,
    body: { kind: block ? 'block' : 'expr', hole: bodyId, hasVar: block && (hasVar(fn) || (node.body as t.BlockStatement).directives.length > 0) },
    closed: isClosed(fn),
  };
}

function paramOf(param: t.Node): Param {
  if (t.isIdentifier(param)) {
    if (param.optional) return { k: 'complex' };
    return { k: 'id', name: param.name, text: param.name };
  }
  if (t.isObjectPattern(param)) {
    const props = param.properties.every((q) => t.isObjectProperty(q) && !q.computed && propKey(q) !== null && t.isIdentifier(q.value))
      ? param.properties.map((q) => ({ key: propKey(q as t.ObjectProperty)!, local: ((q as t.ObjectProperty).value as t.Identifier).name }))
      : null;
    return { k: 'obj', props, text: textOf(stripTypes(param)) };
  }
  if (t.isArrayPattern(param)) {
    const elems = param.elements.every((e) => e === null || t.isIdentifier(e)) ? param.elements.map((e) => (e ? (e as t.Identifier).name : null)) : null;
    return { k: 'arr', elems, text: textOf(stripTypes(param)) };
  }
  return { k: 'complex' };
}

function stripTypes<N extends t.Node>(node: N): N {
  const copy = t.cloneNode(node, true, true);
  t.traverseFast(copy, (n) => {
    if ('typeAnnotation' in n && (t.isIdentifier(n) || t.isObjectPattern(n) || t.isArrayPattern(n))) (n as { typeAnnotation?: unknown }).typeAnnotation = null;
  });
  return copy;
}

function textOf(node: t.Node): string {
  return generate(node).code;
}

function propKey(prop: t.ObjectProperty): string | null {
  const k = prop.key;
  if (!prop.computed && t.isIdentifier(k)) return k.name;
  if (t.isStringLiteral(k)) return k.value;
  if (t.isNumericLiteral(k)) return String(k.value);
  return null;
}

/** 함수가 자기 밖의 지역 바인딩·this·arguments 를 쓰지 않으면 모듈 최상위로 옮길 수 있습니다. */
function isClosed(fn: NodePath<t.Function>): boolean {
  let closed = true;
  const programScope = fn.scope.getProgramParent();
  const arrow = fn.isArrowFunctionExpression();
  fn.traverse({
    ReferencedIdentifier(p) {
      const name = (p.node as t.Identifier).name;
      const b = p.scope.getBinding(name);
      if (!b) {
        if (name === 'arguments' && arrow) closed = false;
        return;
      }
      if (b.scope === programScope) return;
      if (isWithin(b.scope.path, fn)) return;
      closed = false;
    },
    ThisExpression(p) {
      if (arrow && !p.findParent((q) => q.isFunction() && !q.isArrowFunctionExpression() && fn.isAncestor(q))) closed = false;
    },
    Super() { closed = false; },
    MetaProperty() { closed = false; },
  });
  return closed;
}

function isWithin(p: NodePath, ancestor: NodePath): boolean {
  return p === ancestor || ancestor.isAncestor(p);
}

function hasVar(fn: NodePath<t.Function>): boolean {
  let found = false;
  fn.get('body').traverse({
    Function(p) { p.skip(); },
    VariableDeclaration(p) { if (p.node.kind === 'var') found = true; },
  });
  return found;
}

function hasAwaitOrYield(p: NodePath): boolean {
  // 함수 리터럴 안의 await 는 그 함수의 것이라 감싸도 됩니다.
  if (unwrapPath(p).isFunction()) return false;
  if (t.isAwaitExpression(p.node) || t.isYieldExpression(p.node)) return true;
  let found = false;
  p.traverse({
    Function(q) { q.skip(); },
    AwaitExpression() { found = true; },
    YieldExpression() { found = true; },
  });
  return found;
}

/** 부작용 없이 다시 읽어도 되는 식입니다(멤버 읽기는 가정 A1 에 따라 순수로 봅니다). */
function isPure(n: t.Node): boolean {
  n = unwrap(n);
  if (t.isIdentifier(n) || t.isThisExpression(n) || t.isLiteral(n) && !t.isTemplateLiteral(n)) return true;
  if (t.isTemplateLiteral(n)) return n.expressions.every((e) => isPure(e));
  if (t.isArrowFunctionExpression(n) || t.isFunctionExpression(n)) return true;
  if (t.isMemberExpression(n)) return isPure(n.object) && (!n.computed || t.isLiteral(n.property));
  if (t.isUnaryExpression(n)) return ['-', '+', '!', 'void', 'typeof', '~'].includes(n.operator) && isPure(n.argument);
  return false;
}

/** 타입 표기·괄호처럼 값에 영향 없는 감싸개를 벗깁니다. */
function unwrap(n: t.Node): t.Node {
  for (;;) {
    if (t.isTSAsExpression(n) || t.isTSSatisfiesExpression(n) || t.isTSNonNullExpression(n) || t.isParenthesizedExpression(n) || t.isTSTypeAssertion(n)) n = n.expression;
    else return n;
  }
}

function unwrapPath(p: NodePath): NodePath {
  let cur = p;
  while (cur.isTSAsExpression() || cur.isTSSatisfiesExpression() || cur.isTSNonNullExpression() || cur.isParenthesizedExpression() || cur.isTSTypeAssertion()) {
    cur = cur.get('expression') as NodePath;
  }
  return cur;
}

// ── 자리 판정과 출력 ────────────────────────────────────────────

function positionOf(terminal: NodePath): Position {
  const parent = terminal.parentPath!;
  if (parent.isReturnStatement()) return 'return';
  if (parent.isArrowFunctionExpression() && parent.node.body === terminal.node) return 'return';
  if (parent.isExpressionStatement()) return 'statement';
  if (parent.isVariableDeclarator() && parent.node.init === terminal.node) {
    const decl = parent.parentPath!;
    if (decl.isVariableDeclaration() && decl.node.declarations.length === 1 && inStatementList(decl)) return 'assign';
  }
  return 'expression';
}

function inStatementList(decl: NodePath): boolean {
  const target = decl.parentPath?.isExportNamedDeclaration() ? decl.parentPath : decl;
  return typeof target.key === 'number' && Array.isArray(target.container);
}

/**
 * 식 자리 임시 변수를 선언할 문장입니다. match 를 둘러싼 가장 가까운 함수 안의 문장이어야 합니다
 * (함수 밖에 두면 가드를 거친 재귀 호출이 임시 변수를 덮어씀). 매개변수 기본값·클래스 필드처럼 그런 문장이 없으면 null 이고, 그때는 IIFE 를 씁니다.
 */
function tempAnchor(terminal: NodePath): { kind: 'stmt'; path: NodePath } | { kind: 'arrow'; path: NodePath<t.ArrowFunctionExpression> } | null {
  const fn = terminal.getFunctionParent();
  let stmt = terminal.getStatementParent();
  // for 머리의 변수 선언·export 안 선언처럼 앞에 문장을 넣을 수 없는 자리는 바깥 문장으로 올라갑니다.
  while (stmt && stmt.listKey === undefined && !['body', 'consequent', 'alternate'].includes(String(stmt.key))) {
    stmt = stmt.parentPath?.getStatementParent() ?? null;
  }
  if (stmt && stmt.getFunctionParent() === fn && (!fn || fn.isAncestor(stmt))) {
    let anchor: NodePath = stmt;
    while (anchor.parentPath?.isLabeledStatement()) anchor = anchor.parentPath;
    return { kind: 'stmt', path: anchor };
  }
  if (fn?.isArrowFunctionExpression() && !t.isBlockStatement(fn.node.body) && (fn.get('body') as NodePath).isAncestor(terminal)) {
    return { kind: 'arrow', path: fn };
  }
  return null;
}

function declareTemps(anchor: NonNullable<ReturnType<typeof tempAnchor>>, temps: string[]): void {
  const decl = t.variableDeclaration('let', temps.map((n) => t.variableDeclarator(t.identifier(n))));
  if (anchor.kind === 'arrow') {
    const body = anchor.path.node.body as t.Expression;
    anchor.path.get('body').replaceWith(t.blockStatement([decl, t.returnStatement(body)]));
    return;
  }
  const at = anchor.path;
  if (typeof at.key === 'number' && Array.isArray(at.container)) at.insertBefore(decl);
  else at.replaceWith(t.blockStatement([decl, at.node as t.Statement]));
}

function splice(terminal: NodePath<t.CallExpression>, position: Position, code: string, resultVar: string | undefined, ctx: Ctx): void {
  if (position === 'expression') {
    terminal.replaceWith(fill(parseExpression(code), ctx));
    return;
  }
  const stmts = fillStatements(parse(code, { sourceType: 'module', allowReturnOutsideFunction: true }).program.body, ctx);
  const parent = terminal.parentPath!;
  switch (position) {
    case 'return':
      if (parent.isArrowFunctionExpression()) (parent.get('body') as NodePath).replaceWith(t.blockStatement(stmts));
      else parent.replaceWith(t.blockStatement(stmts));
      return;
    case 'statement':
      parent.replaceWithMultiple(stmts);
      return;
    case 'assign': {
      const decl = parent.parentPath!;
      const target = decl.parentPath?.isExportNamedDeclaration() ? decl.parentPath : decl;
      target.insertBefore(stmts);
      terminal.replaceWith(t.identifier(resultVar!));
    }
  }
}

function hoist(code: string, ctx: Ctx): void {
  const stmts = fillStatements(parse(code, { sourceType: 'module' }).program.body, ctx);
  const body = ctx.program.get('body');
  const lastImport = body.filter((s) => s.isImportDeclaration()).at(-1);
  if (lastImport) lastImport.insertAfter(stmts);
  else ctx.program.unshiftContainer('body', stmts);
}

/** 코어 출력의 구멍 식별자·본문 문장을 원본 노드로 바꿉니다. 같은 구멍이 두 번 나오면 두 번째부터는 복제합니다. */
function fill<N extends t.Node>(root: N, ctx: Ctx): N {
  const used = new Set<number>();
  const take = (id: number) => {
    const n = ctx.holes.get(id);
    if (!n) throw new Error(`patty: 구멍 ${id} 이 없습니다`);
    if (used.has(id)) return t.cloneNode(n, true);
    used.add(id);
    return n;
  };
  const visit = (node: t.Node): t.Node => {
    if (t.isIdentifier(node)) {
      const m = HOLE.exec(node.name);
      if (m) return take(Number(m[1]));
    }
    for (const k of t.VISITOR_KEYS[node.type] ?? []) {
      const child = (node as unknown as Record<string, unknown>)[k];
      if (Array.isArray(child)) {
        const out: unknown[] = [];
        for (const c of child) {
          if (c && t.isExpressionStatement(c) && t.isIdentifier(c.expression) && BODY.test(c.expression.name)) {
            const block = take(Number(BODY.exec(c.expression.name)![1])) as t.BlockStatement;
            out.push(...block.body);
          } else out.push(c && typeof c === 'object' && 'type' in c ? visit(c as t.Node) : c);
        }
        (node as unknown as Record<string, unknown>)[k] = out;
      } else if (child && typeof child === 'object' && 'type' in child) {
        (node as unknown as Record<string, unknown>)[k] = visit(child as t.Node);
      }
    }
    return node;
  };
  return visit(root) as N;
}

function fillStatements(stmts: t.Statement[], ctx: Ctx): t.Statement[] {
  return (fill(t.blockStatement(stmts), ctx) as t.BlockStatement).body;
}

/** @justive/patty-runtime 의 도우미 import 를 (처음 쓸 때) 더하고 지역 이름을 돌려줍니다. */
function runtimeName(ctx: Ctx, name: string): string {
  const known = ctx.runtimeNames.get(name);
  if (known) return known;
  const local = ctx.program.scope.generateUid(name);
  ctx.program.unshiftContainer('body', t.importDeclaration([t.importSpecifier(t.identifier(local), t.identifier(name))], t.stringLiteral('@justive/patty-runtime')));
  ctx.runtimeNames.set(name, local);
  return local;
}

function nonExhaustiveName(ctx: Ctx): string {
  if (ctx.neName) return ctx.neName;
  for (const [local, exported] of ctx.imports.named) if (exported === 'NonExhaustiveError') return (ctx.neName = local);
  const local = ctx.program.scope.generateUid('NonExhaustiveError');
  ctx.imports.decls[0]!.pushContainer('specifiers', t.importSpecifier(t.identifier(local), t.identifier('NonExhaustiveError')));
  ctx.imports.named.set(local, 'NonExhaustiveError');
  return (ctx.neName = local);
}

// ── 위치·오류 ───────────────────────────────────────────────────

function locOf(node: t.Node | null | undefined, file: string): Loc | undefined {
  const s = node?.loc?.start;
  return s ? { file, line: s.line, column: s.column + 1 } : undefined;
}

const key = (l: Loc) => `${l.line}:${l.column}`;

function frameError(path: NodePath, e: PattyError): Error {
  return path.buildCodeFrameError(`[patty] ${formatDiagnostic({ ...e.diagnostic, loc: undefined })}`);
}

function findTsconfig(file: string): string {
  let dir = dirname(resolve(file));
  for (;;) {
    const candidate = join(dir, 'tsconfig.json');
    if (existsSync(candidate)) return candidate;
    const up = dirname(dir);
    if (up === dir) return join(process.cwd(), 'tsconfig.json');
    dir = up;
  }
}

function providerFor(tsconfig: string): TypeProvider {
  let p = providers.get(tsconfig);
  if (!p) providers.set(tsconfig, (p = createTypeProvider({ tsconfig })));
  return p;
}
