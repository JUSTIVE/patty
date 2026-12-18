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
  | { t: 'typeof'; type: TypeofKind }
  | { t: 'nullish' }
  | { t: 'nonNullable' }
  | { t: 'obj'; props: { key: string; p: Pat }[] }
  | { t: 'tuple'; items: Pat[] }
  | { t: 'array'; p: Pat | null }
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

const P_FUNCTIONS = new Set(['union', 'intersection', 'not', 'when', 'select', 'optional', 'instanceOf', 'shape', 'array']);
const P_LATER = new Set(['set', 'map', 'record']);

const STRING_CHECKS: Record<string, number> = {
  startsWith: 1, endsWith: 1, includes: 1, minLength: 1, length: 1, maxLength: 1, regex: 1,
};
const NUMBER_CHECKS: Record<string, number> = {
  between: 2, lt: 1, gt: 1, lte: 1, gte: 1, int: 0, finite: 0, positive: 0, negative: 0,
};
const BIGINT_CHECKS: Record<string, number> = {
  between: 2, lt: 1, gt: 1, lte: 1, gte: 1, positive: 0, negative: 0,
};

export function normalizePattern(syn: Syn, loc?: Loc): Pat {
  const v = evalSyn(syn, loc);
  if (v.k !== 'pat') throw new PattyError('PATTY005', `P 의 함수 \`${v.k === 'fn' ? v.name : 'P'}\` 를 호출하지 않고 패턴 자리에 썼습니다.`, loc);
  return v.pat;
}

function evalSyn(syn: Syn, loc?: Loc): PVal {
  switch (syn.k) {
    case 'lit':
      return pat({ t: 'lit', v: syn.v });
    case 'obj':
      return pat({ t: 'obj', props: syn.props.map((p) => ({ key: p.key, p: normalizePattern(p.value, loc) })) });
    case 'arr': {
      if (syn.items.some((i) => i.k === 'spread')) {
        throw new PattyError('PATTY005', '가변 길이 튜플 패턴(`...P.array()`)은 아직 지원하지 않습니다(M3).', loc);
      }
      return pat({ t: 'tuple', items: syn.items.map((i) => normalizePattern(i, loc)) });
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

function dynamicValue(ref: Ref, loc?: Loc): Pat {
  const kind = ref.facts.valueKind ?? 'unknown';
  if (ref.facts.fn) return { t: 'value', ref, eq: '===' };
  switch (kind) {
    case 'string': case 'boolean': case 'bigint': case 'symbol': case 'nullish': case 'function':
      return { t: 'value', ref, eq: '===' };
    case 'number': case 'primitive':
      return { t: 'value', ref, eq: 'Object.is' };
    default:
      throw new PattyError(
        'PATTY002',
        `원시값인지 알 수 없는 동적 패턴입니다(타입: ${kind}). 타입을 원시값으로 좁히거나 패턴을 리터럴로 쓰세요.`,
        ref.facts.loc ?? loc,
      );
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
  return { t: 'select', key: key ?? ANON, p: none ? null : normalizePattern(sub, loc) };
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
 * 선택 키 목록입니다. ts-pattern 의 getSelectionKeys 와 같은 순서(첫 등장 순)이며, not·shape 안은 뺍니다.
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
    case 'optional':
      selectionKeys(p.p, out);
      break;
    case 'array':
      if (p.p) selectionKeys(p.p, out);
      break;
    case 'select':
      add(p.key);
      if (p.p) selectionKeys(p.p, out);
      break;
  }
  return out;
}

/** 패턴이 undefined 를 반드시 거부하는지입니다. 참이면 객체 키의 `in` 검사를 뺄 수 있습니다(가정 A2). */
export function rejectsUndefined(p: Pat): boolean {
  switch (p.t) {
    case 'lit': return p.v !== undefined;
    case 'typeof': case 'nonNullable': case 'obj': case 'tuple': case 'array': case 'check': return true;
    case 'and': return p.ps.some(rejectsUndefined);
    case 'or': return p.ps.every(rejectsUndefined);
    case 'select': return p.p !== null && rejectsUndefined(p.p);
    case 'shape': return rejectsUndefined(p.p);
    case 'value': return p.ref.facts.valueKind !== undefined && p.ref.facts.valueKind !== 'nullish' && p.ref.facts.valueKind !== 'primitive' && p.ref.facts.valueKind !== 'unknown';
    default: return false;
  }
}
