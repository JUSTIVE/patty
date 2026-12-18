/**
 * 파서 없이 MatchSite 를 조립해 컴파일·실행하는 시험용 도구입니다.
 * 구멍 자리는 등록한 원본 텍스트로 바꿔 넣고 new Function 으로 실행합니다.
 */
import { NonExhaustiveError } from 'ts-pattern';
import { bodyName, compileMatch, holeName, type FnFacts, type HoleFacts, type MatchSite, type Param, type Syn } from '../src/index.ts';

export class Holes {
  private texts = new Map<number, string>();
  private bodies = new Map<number, number>();
  private n = 0;

  /** 식 자리 인라인용: 함수 본문 텍스트에서 매개변수 이름을 바꿉니다(시험용 단어 단위 치환). */
  rename(fnHole: number, name: string): string {
    const body = this.bodies.get(fnHole)!;
    const next = `${name}$r${fnHole}`;
    this.texts.set(body, this.texts.get(body)!.replace(new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])`, 'g'), next));
    return next;
  }

  expr(text: string, facts: Partial<HoleFacts> = {}): Syn & { k: 'hole' } {
    const id = this.n++;
    this.texts.set(id, text);
    return { k: 'hole', id, facts: { pure: true, ...facts } };
  }

  /** 식 본문 화살표 함수입니다. params 는 단순 식별자 이름 목록입니다. */
  arrow(params: string[] | Param[], body: string, opts: { block?: boolean; closed?: boolean } = {}): Syn & { k: 'hole' } {
    const ps: Param[] = params.map((p) => (typeof p === 'string' ? { k: 'id', name: p, text: p } : p));
    const bodyId = this.n++;
    this.texts.set(bodyId, opts.block ? body.replace(/^\{|\}$/g, '') : `(${body})`);
    const fn: FnFacts = {
      arrow: true, async: false, generator: false, params: ps,
      body: { kind: opts.block ? 'block' : 'expr', hole: bodyId, hasVar: false },
      closed: opts.closed ?? false,
    };
    const text = `(${ps.map((p) => ('text' in p ? p.text : '')).join(', ')}) => ${opts.block ? body : `(${body})`}`;
    const h = this.expr(text, { fn });
    this.bodies.set(h.id, bodyId);
    return h;
  }

  fill(code: string): string {
    let out = code;
    for (const [id, text] of this.texts) {
      out = out.split(`${bodyName(id)};`).join(text).split(holeName(id)).join(text);
    }
    return out;
  }
}

export const P_ = { k: 'P' } as const;
export const lit = (v: any): Syn => ({ k: 'lit', v });
export const obj = (o: Record<string, Syn>): Syn => ({ k: 'obj', props: Object.entries(o).map(([key, value]) => ({ key, value })) });
export const arr = (...items: Syn[]): Syn => ({ k: 'arr', items });
export const pm = (...path: string[]): Syn => path.reduce<Syn>((acc, prop) => ({ k: 'member', obj: acc, prop }), P_);
export const call = (callee: Syn, ...args: Syn[]): Syn => ({ k: 'call', callee, args });

/**
 * site 를 컴파일해 `(env) => 결과` 함수로 돌려줍니다. env 의 키는 원본 텍스트에서 쓰는 지역 변수입니다.
 */
export function build(h: Holes, site: MatchSite, envNames: string[], ternary = false): { fn: (...env: any[]) => any; code: string } {
  let n = 0;
  const out = compileMatch(site, {
    fresh: (hint) => `$${hint}${n++}`,
    nonExhaustiveError: () => 'NonExhaustiveError',
    ...(ternary ? { exprTemps: true, renameParam: (id: number, name: string) => h.rename(id, name) } : {}),
  });
  let body: string;
  switch (site.position) {
    case 'return': body = out.code; break;
    case 'expression': body = `${out.temps?.length ? `let ${out.temps.join(', ')};\n` : ''}return ${out.code};`; break;
    case 'assign': body = `${out.code}\nreturn ${out.resultVar};`; break;
    case 'statement': body = `${out.code}\nreturn 'done';`; break;
  }
  const code = h.fill(`${out.hoisted.join('\n')}\nreturn (${envNames.join(', ')}) => {\n${body}\n};`);
  const fn = new Function('NonExhaustiveError', code)(NonExhaustiveError);
  return { fn, code };
}

/** -0·NaN·undefined·키 순서까지 구분하는 직렬화입니다. */
export function show(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    x === undefined ? '<undefined>' : Object.is(x, -0) ? '<-0>' : typeof x === 'number' && Number.isNaN(x) ? '<NaN>' : typeof x === 'bigint' ? `${x}n` : x,
  );
}

export function outcome(f: () => unknown): string {
  try {
    return 'ok ' + show(f());
  } catch (e: any) {
    return `throw ${e?.constructor?.name}: ${e?.message}`;
  }
}
