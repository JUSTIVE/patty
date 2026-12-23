/**
 * 패턴 정규화입니다. `P.*` 사슬을 작은 원시 패턴 집합으로 풉니다.
 *
 * 원시 집합과 ts-pattern 5.9.2 구현의 대응:
 * - `P.string.startsWith(a)` 는 ts-pattern 에서 `intersection(when(isString), when(v => isString(v) && v.startsWith(a)))` 입니다.
 *   여기서는 `and[typeof string, check startsWith]` 로 두고, check 는 앞의 typeof 가 이미 참이라고 보고 typeof 를 다시 쓰지 않습니다.
 * - `P.shape(p)` 는 `when(isMatching(p))` 라 선택을 버립니다 → 'shape'.
 */
import { PattyError } from './diagnostics.ts';
import type { HoleFacts, HoleId, Loc, Syn } from './syntax.ts';

export const ANON = '@ts-pattern/anonymous-select-key';

export type CheckKind =
  | 'startsWith' | 'endsWith' | 'includes' | 'minLength' | 'length' | 'maxLength' | 'regex'
  | 'between' | 'lt' | 'gt' | 'lte' | 'gte' | 'int' | 'finite' | 'positive' | 'negative';

export type TypeofKind = 'string' | 'number' | 'bigint' | 'boolean' | 'symbol';

/** 동적 값(원본 조각)입니다. 순수하지 않으면 코드 생성 때 앞으로 끌어올립니다. */
export interface Ref {
  id: HoleId;
  facts: HoleFacts;
}

/** 가드 사슬(`.startsWith(x)` 등)의 인자입니다. */
export type Arg = { k: 'lit'; v: string | number | boolean | bigint | null | undefined } | { k: 'ref'; ref: Ref };

export type Pat =
  | { t: 'any' }
  | { t: 'lit'; v: string | number | boolean | bigint | null | undefined }
  | { t: 'value'; ref: Ref; eq: '===' | 'Object.is' }
  /** 빌드 때 모양을 알 수 없는 패턴(런타임 값). @justive/patty-runtime 의 matchPattern 으로 맞춥니다. */
  | { t: 'runtime'; ref: Ref }
  /** ref 가 undefined 면 늘 맞고, 아니면 p 를 맞춥니다(P.select 의 하위 패턴 자리에 런타임 값이 올 때). */
  | { t: 'ifDefined'; ref: Ref; p: Pat }
  | { t: 'typeof'; type: TypeofKind }
  | { t: 'nullish' }
  | { t: 'nonNullable' }
  | { t: 'obj'; props: { key: string | Ref; p: Pat }[] }
  | { t: 'tuple'; items: Pat[] }
  | { t: 'array'; p: Pat | null }
  /** 가변 길이 튜플 [...start, ...rest, ...end]. rest 는 가운데 조각 배열에 맞추는 패턴(P.array 계열)입니다. */
  | { t: 'vtuple'; start: Pat[]; rest: Pat; end: Pat[] }
  | { t: 'set'; p: Pat | null }
  | { t: 'map'; kv: { k: Pat; v: Pat } | null }
  | { t: 'record'; k: Pat; v: Pat }
  | { t: 'guard'; fn: Ref }
  | { t: 'instanceOf'; ctor: Ref }
  | { t: 'check'; kind: CheckKind; args: Arg[] }
  | { t: 'and'; ps: Pat[] }
  | { t: 'or'; ps: Pat[] }
  | { t: 'not'; p: Pat }
  | { t: 'select'; key: string; p: Pat | null }
  | { t: 'optional'; p: Pat }
  | { t: 'shape'; p: Pat };

type Chain = 'none' | 'basic' | 'string' | 'number' | 'bigint' | 'array';

/** P 표현식을 해석하는 동안의 값입니다. */
type PVal =
  | { k: 'ns' }
  | { k: 'fn'; name: string; recv?: PatVal }
  | PatVal;

interface PatVal {
  k: 'pat';
  pat: Pat;
  chain: Chain;
}

const pat = (p: Pat, chain: Chain = 'none'): PatVal => ({ k: 'pat', pat: p, chain });

const P_VALUES: Record<string, () => PatVal> = {
  _: () => pat({ t: 'any' }, 'basic'),
  any: () => pat({ t: 'any' }, 'basic'),
  unknown: () => pat({ t: 'any' }, 'basic'),
  string: () => pat({ t: 'typeof', type: 'string' }, 'string'),
  number: () => pat({ t: 'typeof', type: 'number' }, 'number'),
  bigint: () => pat({ t: 'typeof', type: 'bigint' }, 'bigint'),
  boolean: () => pat({ t: 'typeof', type: 'boolean' }, 'basic'),
  symbol: () => pat({ t: 'typeof', type: 'symbol' }, 'basic'),
  nullish: () => pat({ t: 'nullish' }, 'basic'),
  nonNullable: () => pat({ t: 'nonNullable' }, 'basic'),
};

const P_FUNCTIONS = new Set(['union', 'intersection', 'not', 'when', 'select', 'optional', 'instanceOf', 'shape', 'array', 'set', 'map', 'record']);
const P_LATER = new Set<string>();

const STRING_CHECKS: Record<string, number> = {
  startsWith: 1, endsWith: 1, includes: 1, minLength: 1, length: 1, maxLength: 1, regex: 1,
};
const NUMBER_CHECKS: Record<string, number> = {
  between: 2, lt: 1, gt: 1, lte: 1, gte: 1, int: 0, finite: 0, positive: 0, negative: 0,
};
const BIGINT_CHECKS: Record<string, number> = {
  between: 2, lt: 1, gt: 1, lte: 1, gte: 1, positive: 0, negative: 0,
};

let onFallback: ((id: HoleId) => void) | undefined;

/**
 * 패턴을 정규화합니다. 정적으로 풀 수 없는 구문에 원본 조각(whole)이 있으면 그 조각을 런타임 값 패턴으로 바꾸고
 * fallback 에 알립니다(코드 생성기가 그 조각의 평가 순서를 맞추는 데 씀).
 */
export function normalizePattern(syn: Syn, loc?: Loc, fallback?: (id: HoleId) => void): Pat {
  const outer = onFallback;
  if (fallback) onFallback = fallback;
  try {
    const v = evalSyn(syn, loc);
    if (v.k !== 'pat') throw new PattyError('PATTY005', `P 의 함수 \`${v.k === 'fn' ? v.name : 'P'}\` 를 호출하지 않고 패턴 자리에 썼습니다.`, loc);
    return v.pat;
  } catch (e) {
    const whole = 'whole' in syn ? syn.whole : undefined;
    if (!(e instanceof PattyError) || !whole) throw e;
    onFallback?.(whole.id);
    return { t: 'runtime', ref: { id: whole.id, facts: whole.facts } };
  } finally {
    if (fallback) onFallback = outer;
  }
}

function evalSyn(syn: Syn, loc?: Loc): PVal {
  switch (syn.k) {
    case 'lit':
      return pat({ t: 'lit', v: syn.v });
    case 'obj':
      return pat({ t: 'obj', props: ownKeysOrder(syn.props.map((p) => ({ key: objKey(p.key, loc), p: normalizePattern(p.value, loc) }))) });
    case 'arr': {
      const spreads = syn.items.filter((i) => i.k === 'spread');
      if (spreads.length === 0) return pat({ t: 'tuple', items: syn.items.map((i) => normalizePattern(i, loc)) });
      if (spreads.length > 1) throw new PattyError('PATTY005', '`...P.array(...)` 를 한 튜플 패턴에 두 번 이상 쓸 수 없습니다(ts-pattern 도 오류).', loc);
      const at = syn.items.findIndex((i) => i.k === 'spread');
      const rest = evalSyn((syn.items[at] as Extract<Syn, { k: 'spread' }>).arg, loc);
      if (rest.k !== 'pat' || rest.chain !== 'array') throw new PattyError('PATTY005', '튜플 패턴에서는 `...P.array(...)` 만 펼칠 수 있습니다.', loc);
      return pat({
        t: 'vtuple',
        start: syn.items.slice(0, at).map((i) => normalizePattern(i, loc)),
        rest: rest.pat,
        end: syn.items.slice(at + 1).map((i) => normalizePattern(i, loc)),
      });
    }
    case 'spread':
      throw new PattyError('PATTY003', '패턴 자리의 스프레드는 정적으로 풀 수 없습니다.', loc);
    case 'unsupported':
      throw new PattyError('PATTY005', `지원하지 않는 패턴 구문입니다: ${syn.what}`, syn.loc ?? loc);
    case 'P':
      return { k: 'ns' };
    case 'hole':
      return pat(dynamicValue({ id: syn.id, facts: syn.facts }, loc));
    case 'member': {
      const obj = evalSyn(syn.obj, loc);
      if (obj.k === 'ns') {
        const mk = P_VALUES[syn.prop];
        if (mk) return mk();
        if (P_FUNCTIONS.has(syn.prop)) return { k: 'fn', name: syn.prop };
        if (P_LATER.has(syn.prop)) throw new PattyError('PATTY005', `\`P.${syn.prop}\` 은 아직 지원하지 않습니다(M3).`, loc);
        throw new PattyError('PATTY005', `알 수 없는 \`P.${syn.prop}\` 입니다.`, loc);
      }
      if (obj.k === 'pat') return { k: 'fn', name: syn.prop, recv: obj };
      throw new PattyError('PATTY005', `\`${obj.name}.${syn.prop}\` 은 지원하지 않습니다.`, loc);
    }
    case 'call': {
      const callee = evalSyn(syn.callee, loc);
      if (callee.k !== 'fn') throw new PattyError('PATTY005', '패턴 자리에서 P 가 아닌 함수를 호출했습니다.', loc);
      return callee.recv ? callMethod(callee.recv, callee.name, syn.args, loc) : callP(callee.name, syn.args, loc);
    }
  }
}

function objKey(key: string | { hole: HoleId; facts: HoleFacts }, loc?: Loc): string | Ref {
  if (typeof key === 'string') return key;
  const ref: Ref = { id: key.hole, facts: key.facts };
  // 심볼이 아닌 계산된 키는 값을 몰라 Reflect.ownKeys 순서(정수 키 먼저)를 정할 수 없습니다.
  if (ref.facts.valueKind !== 'symbol') {
    throw new PattyError('PATTY002', `계산된 키는 문자열 리터럴이나 심볼이어야 합니다(타입: ${ref.facts.valueKind ?? 'unknown'}).`, ref.facts.loc ?? loc);
  }
  return ref;
}

const INDEX = /^(0|[1-9]\d*)$/;

/**
 * ts-pattern 은 Reflect.ownKeys(pattern) 순서로 키를 맞춥니다: 배열 인덱스 같은 정수 키(오름차순) →
 * 그 밖의 문자열 키(처음 나온 순서) → 심볼 키. 같은 키가 두 번 나오면 뒤의 값이 앞 자리를 씁니다.
 */
function ownKeysOrder(props: { key: string | Ref; p: Pat }[]): { key: string | Ref; p: Pat }[] {
  const strings = new Map<string, Pat>();
  const symbols: { key: Ref; p: Pat }[] = [];
  for (const prop of props) {
    if (typeof prop.key === 'string') strings.set(prop.key, prop.p);
    else symbols.push({ key: prop.key, p: prop.p });
  }
  const isIndex = (k: string) => INDEX.test(k) && Number(k) < 2 ** 32 - 1;
  const index = [...strings.keys()].filter(isIndex).sort((a, b) => Number(a) - Number(b));
  const named = [...strings.keys()].filter((k) => !isIndex(k));
  return [...[...index, ...named].map((k) => ({ key: k, p: strings.get(k)! })), ...symbols];
}

function dynamicValue(ref: Ref, loc?: Loc): Pat {
  const kind = ref.facts.valueKind ?? 'unknown';
  if (ref.facts.fn) return { t: 'value', ref, eq: '===' };
  switch (kind) {
    case 'string': case 'boolean': case 'bigint': case 'symbol': case 'nullish': case 'function':
      return { t: 'value', ref, eq: '===' };
    case 'number': case 'primitive':
      return { t: 'value', ref, eq: 'Object.is' };
    default:
      // 객체·알 수 없는 타입: 패턴일 수 있어(사용자 matcher, 패턴을 담은 변수) 그 조각만 런타임에 맞춥니다.
      return { t: 'runtime', ref };
  }
}

function refArg(syn: Syn, what: string, loc?: Loc): Ref {
  if (syn.k === 'hole') return { id: syn.id, facts: syn.facts };
  throw new PattyError('PATTY005', `${what} 인자는 식이어야 합니다.`, loc);
}

function checkArg(syn: Syn, loc?: Loc): Arg {
  if (syn.k === 'lit') return { k: 'lit', v: syn.v };
  if (syn.k === 'hole') return { k: 'ref', ref: { id: syn.id, facts: syn.facts } };
  throw new PattyError('PATTY005', '가드 사슬 인자는 리터럴이나 식이어야 합니다.', loc);
}

function callP(name: string, args: Syn[], loc?: Loc): PatVal {
  const pats = () => args.map((a) => normalizePattern(a, loc));
  switch (name) {
    case 'union':
      return pat({ t: 'or', ps: pats() }, 'basic');
    case 'intersection':
      return pat({ t: 'and', ps: pats() }, 'basic');
    case 'not':
      return pat({ t: 'not', p: one(pats(), 'P.not', loc) }, 'basic');
    case 'optional':
      return pat({ t: 'optional', p: one(pats(), 'P.optional', loc) }, 'basic');
    case 'shape':
      return pat({ t: 'shape', p: one(pats(), 'P.shape', loc) }, 'basic');
    case 'when':
      // P.when 은 chainable 이 아닙니다.
      return pat({ t: 'guard', fn: refArg(args[0] ?? { k: 'lit', v: undefined }, 'P.when', loc) }, 'none');
    case 'instanceOf':
      return pat({ t: 'instanceOf', ctor: refArg(args[0] ?? { k: 'lit', v: undefined }, 'P.instanceOf', loc) }, 'basic');
    case 'select':
      return pat(selectFrom(args, loc), 'basic');
    case 'array':
      // arrayChainable: .optional()·.select() 만 있고 .and()·.or() 는 없습니다.
      return pat({ t: 'array', p: args.length === 0 ? null : normalizePattern(args[0]!, loc) }, 'array');
    case 'set':
      return pat({ t: 'set', p: args.length === 0 ? null : normalizePattern(args[0]!, loc) }, 'basic');
    case 'map':
      // ts-pattern 은 인자가 하나면 비어 있지 않은 Map 을 만날 때 오류를 던집니다. 타입도 막으므로 빌드 에러로 둡니다.
      if (args.length === 1) throw new PattyError('PATTY005', '`P.map` 은 인자가 없거나 (키, 값) 둘이어야 합니다.', loc);
      return pat({ t: 'map', kv: args.length === 0 ? null : { k: normalizePattern(args[0]!, loc), v: normalizePattern(args[1]!, loc) } }, 'basic');
    case 'record':
      if (args.length === 0) throw new PattyError('PATTY005', '`P.record` 에는 (값) 이나 (키, 값) 패턴이 필요합니다.', loc);
      return pat({
        t: 'record',
        k: args.length === 1 ? { t: 'typeof', type: 'string' } : normalizePattern(args[0]!, loc),
        v: normalizePattern(args[args.length === 1 ? 0 : 1]!, loc),
      }, 'basic');
  }
  throw new PattyError('PATTY005', `알 수 없는 \`P.${name}()\` 입니다.`, loc);
}

/** ts-pattern 의 select(...args): 첫 인자가 문자열이면 키, 인자가 둘이면 두 번째가 패턴입니다. */
function selectFrom(args: Syn[], loc?: Loc): Pat {
  const first = args[0];
  if (args.length === 0) return { t: 'select', key: ANON, p: null };
  if (first && first.k === 'hole' && (first.facts.valueKind === 'string' || first.facts.valueKind === 'unknown')) {
    throw new PattyError('PATTY002', 'P.select 의 키는 문자열 리터럴이어야 합니다.', loc);
  }
  const key = first && first.k === 'lit' && typeof first.v === 'string' ? first.v : undefined;
  const sub = args.length === 2 ? args[1]! : key !== undefined ? undefined : first;
  // ts-pattern 은 `pattern === undefined` 이면 하위 패턴 없이 항상 맞습니다.
  const none = !sub || (sub.k === 'lit' && sub.v === undefined);
  if (none) return { t: 'select', key: key ?? ANON, p: null };
  const p = normalizePattern(sub, loc);
  // 런타임 값이면 undefined 일 수 있으므로 그때는 하위 패턴이 없는 것으로 봅니다.
  if (sub.k === 'hole') return { t: 'select', key: key ?? ANON, p: { t: 'ifDefined', ref: { id: sub.id, facts: sub.facts }, p } };
  return { t: 'select', key: key ?? ANON, p };
}

function callMethod(recv: PatVal, name: string, args: Syn[], loc?: Loc): PatVal {
  if (recv.chain === 'none' || (recv.chain === 'array' && name !== 'optional' && name !== 'select')) {
    throw new PattyError('PATTY005', `이 패턴에는 \`.${name}()\` 이 없습니다.`, loc);
  }
  const keep: Chain = recv.chain === 'array' ? 'array' : 'basic';
  switch (name) {
    case 'optional':
      return pat({ t: 'optional', p: recv.pat }, keep);
    case 'and':
      return pat({ t: 'and', ps: [recv.pat, normalizePattern(args[0] ?? { k: 'lit', v: undefined }, loc)] }, 'basic');
    case 'or':
      return pat({ t: 'or', ps: [recv.pat, normalizePattern(args[0] ?? { k: 'lit', v: undefined }, loc)] }, 'basic');
    case 'select': {
      const a = args[0];
      if (a && !(a.k === 'lit' && typeof a.v === 'string')) {
        throw new PattyError('PATTY002', '`.select()` 의 키는 문자열 리터럴이어야 합니다.', loc);
      }
      const key = a && a.k === 'lit' && typeof a.v === 'string' ? a.v : ANON;
      return pat({ t: 'select', key, p: recv.pat }, keep);
    }
  }
  const table = recv.chain === 'string' ? STRING_CHECKS : recv.chain === 'number' ? NUMBER_CHECKS : recv.chain === 'bigint' ? BIGINT_CHECKS : {};
  const arity = table[name];
  if (arity === undefined) throw new PattyError('PATTY005', `이 패턴에는 \`.${name}()\` 이 없습니다.`, loc);
  const check: Pat = { t: 'check', kind: name as CheckKind, args: args.slice(0, arity).map((a) => checkArg(a, loc)) };
  return pat({ t: 'and', ps: [recv.pat, check] }, recv.chain);
}

function one(ps: Pat[], what: string, loc?: Loc): Pat {
  const p = ps[0];
  if (!p) throw new PattyError('PATTY005', `${what} 에 패턴 인자가 없습니다.`, loc);
  return p;
}

/**
 * getSelectionKeys 순서의 선택 키 조각입니다. 런타임 패턴 자리에는 그 Ref 가 들어갑니다(키는 실행할 때 압니다).
 */
export function selectionKeyParts(p: Pat, out: (string | Ref)[] = []): (string | Ref)[] {
  switch (p.t) {
    case 'obj': for (const prop of p.props) selectionKeyParts(prop.p, out); break;
    case 'tuple': for (const i of p.items) selectionKeyParts(i, out); break;
    case 'vtuple':
      for (const i of p.start) selectionKeyParts(i, out);
      selectionKeyParts(p.rest, out);
      for (const i of p.end) selectionKeyParts(i, out);
      break;
    case 'and': case 'or': for (const q of p.ps) selectionKeyParts(q, out); break;
    case 'optional': selectionKeyParts(p.p, out); break;
    case 'array': case 'set': if (p.p) selectionKeyParts(p.p, out); break;
    case 'map': if (p.kv) { selectionKeyParts(p.kv.k, out); selectionKeyParts(p.kv.v, out); } break;
    case 'record': selectionKeyParts(p.k, out); selectionKeyParts(p.v, out); break;
    case 'select': out.push(p.key); if (p.p) selectionKeyParts(p.p, out); break;
    case 'runtime': out.push(p.ref); break;
    case 'ifDefined': selectionKeyParts(p.p, out); break;
  }
  return out;
}

/** 패턴에 런타임 조각이 있어 선택 키를 빌드 때 다 알 수 없는지입니다. */
export function hasRuntimeKeys(p: Pat): boolean {
  return selectionKeyParts(p).some((x) => typeof x !== 'string');
}

/**
 * 선택 키 목록입니다. ts-pattern 의 getSelectionKeys 와 같은 순서(첫 등장 순)이며, not·shape 안은 뺍니다.
 * 런타임 조각의 키는 들어 있지 않습니다(hasRuntimeKeys 로 확인).
 */
export function selectionKeys(p: Pat, out: string[] = []): string[] {
  const add = (k: string) => {
    if (!out.includes(k)) out.push(k);
  };
  switch (p.t) {
    case 'obj':
      for (const prop of p.props) selectionKeys(prop.p, out);
      break;
    case 'tuple':
      for (const i of p.items) selectionKeys(i, out);
      break;
    case 'and': case 'or':
      for (const q of p.ps) selectionKeys(q, out);
      break;
    case 'optional': case 'ifDefined':
      selectionKeys(p.p, out);
      break;
    case 'array': case 'set':
      if (p.p) selectionKeys(p.p, out);
      break;
    case 'vtuple':
      // 소스 순서(앞 → 가운데 → 뒤). 실제로 쓰는 순서는 writeKeys 를 보세요.
      for (const i of p.start) selectionKeys(i, out);
      selectionKeys(p.rest, out);
      for (const i of p.end) selectionKeys(i, out);
      break;
    case 'map':
      if (p.kv) { selectionKeys(p.kv.k, out); selectionKeys(p.kv.v, out); }
      break;
    case 'record':
      selectionKeys(p.k, out);
      selectionKeys(p.v, out);
      break;
    case 'select':
      add(p.key);
      if (p.p) selectionKeys(p.p, out);
      break;
  }
  return out;
}

/**
 * 맞을 때 선택을 실제로 쓰는 순서입니다(첫 등장 순). selectionKeys(ts-pattern 의 getSelectionKeys, 소스 순서)와
 * 다른 곳은 가변 튜플뿐입니다: 앞 → 뒤 → 가운데 순서로 맞추기 때문입니다.
 * P.union 은 시작할 때 모든 키를 소스 순서로 먼저 쓰므로 selectionKeys 순서입니다.
 */
export function writeKeys(p: Pat, out: string[] = []): string[] {
  const add = (k: string) => {
    if (!out.includes(k)) out.push(k);
  };
  switch (p.t) {
    case 'obj': for (const prop of p.props) writeKeys(prop.p, out); break;
    case 'tuple': for (const i of p.items) writeKeys(i, out); break;
    case 'vtuple':
      for (const i of p.start) writeKeys(i, out);
      for (const i of p.end) writeKeys(i, out);
      writeKeys(p.rest, out);
      break;
    case 'and': for (const q of p.ps) writeKeys(q, out); break;
    case 'or': for (const k of selectionKeys(p)) add(k); break;
    case 'optional': case 'array': case 'set': if (p.p) writeKeys(p.p, out); break;
    case 'map': if (p.kv) { writeKeys(p.kv.k, out); writeKeys(p.kv.v, out); } break;
    case 'record': writeKeys(p.k, out); writeKeys(p.v, out); break;
    case 'select': add(p.key); if (p.p) writeKeys(p.p, out); break;
    case 'ifDefined': writeKeys(p.p, out); break;
  }
  return out;
}

/**
 * 맞았을 때 선택 키가 있을지 없을지가 실행에 따라 달라지는지입니다.
 * ts-pattern 의 set·map·record 는 원소에 실제로 쓴 키만 만들어서(빈 컬렉션이면 키가 없음), 그 아래에 선택이 있으면 그렇습니다.
 */
export function dynamicKeys(p: Pat): boolean {
  switch (p.t) {
    case 'runtime': return true;
    // undefined 면 하위 패턴의 키를 쓰지 않으므로, 하위에 선택이 있으면 키가 있을지가 실행에 따라 다릅니다.
    case 'ifDefined': return selectionKeyParts(p.p).length > 0;
    // 런타임 조각의 키도 셉니다(selectionKeyParts).
    case 'set': return p.p !== null && selectionKeyParts(p.p).length > 0;
    case 'map': return p.kv !== null && selectionKeyParts(p).length > 0;
    case 'record': return selectionKeyParts(p).length > 0;
    case 'obj': return p.props.some((x) => dynamicKeys(x.p));
    case 'tuple': return p.items.some(dynamicKeys);
    // 가운데와 뒤 모두에 선택이 있으면, 키 순서가 바깥 matcher 에 따라 달라집니다(selectionKeys ≠ writeKeys).
    case 'vtuple': return [...p.start, p.rest, ...p.end].some(dynamicKeys) || (selectionKeyParts(p.rest).length > 0 && p.end.some((e) => selectionKeyParts(e).length > 0));
    case 'and': case 'or': return p.ps.some(dynamicKeys);
    case 'optional': return dynamicKeys(p.p);
    case 'select': case 'array': return p.p !== null && dynamicKeys(p.p);
    default: return false;
  }
}

/** 패턴이 undefined 를 반드시 거부하는지입니다. 참이면 객체 키의 `in` 검사를 뺄 수 있습니다(가정 A2). */
export function rejectsUndefined(p: Pat): boolean {
  switch (p.t) {
    case 'lit': return p.v !== undefined;
    case 'typeof': case 'nonNullable': case 'obj': case 'tuple': case 'vtuple': case 'array': case 'check': case 'set': case 'map': case 'record': return true;
    case 'and': return p.ps.some(rejectsUndefined);
    case 'or': return p.ps.every(rejectsUndefined);
    case 'select': return p.p !== null && rejectsUndefined(p.p);
    case 'shape': return rejectsUndefined(p.p);
    case 'value': return p.ref.facts.valueKind !== undefined && p.ref.facts.valueKind !== 'nullish' && p.ref.facts.valueKind !== 'primitive' && p.ref.facts.valueKind !== 'unknown';
    default: return false;
  }
}
