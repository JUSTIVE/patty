/**
 * 프런트엔드와 코어의 경계입니다.
 *
 * 프런트엔드(Babel·oxc·SWC 플러그인)는 소스에서 `match(...)` 사슬을 찾아 `MatchSite` 로 옮깁니다.
 * 코어는 파서를 모르므로, 원본 소스 조각은 모두 번호 붙은 구멍(`Hole`)으로만 받습니다.
 * 코어 출력에서 구멍 자리는 `holeName(id)` 식별자로, 블록 본문 자리는 `bodyName(id)` 식 문장으로 표시하며
 * 프런트엔드가 그 자리에 원본 조각을 다시 채웁니다.
 */

export type HoleId = number;

export interface Loc {
  file?: string;
  line: number;
  column: number;
}

/** 원본 소스 조각에 대해 프런트엔드(와 타입 제공자)가 알아낸 사실입니다. */
export interface HoleFacts {
  /** 평가해도 부작용이 없습니다(식별자, 멤버 읽기 사슬, 리터럴, 함수 리터럴). */
  pure: boolean;
  /** 함수 리터럴이면 그 모양입니다. */
  fn?: FnFacts;
  /**
   * 타입 검사기가 본 값의 종류입니다. 동적 패턴 값을 풀 때 씁니다.
   * - 'string' | 'boolean' | 'bigint' | 'nullish' | 'symbol' | 'function': `===` 로 비교해도 Object.is 와 같습니다.
   * - 'number' | 'primitive': Object.is 로 비교합니다.
   * - 'object' | 'unknown': 패턴일 수 있어 풀 수 없습니다.
   */
  valueKind?: ValueKind;
  /** 값이 null 이 아닌 객체라고 타입이 보장합니다(typeof 검사 생략에 씀). */
  nonNullObject?: boolean;
  /** 조각 안에 `await`·`yield` 가 있어 함수로 감싸면 안 됩니다. */
  hasAwaitOrYield?: boolean;
  loc?: Loc;
}

export type ValueKind =
  | 'string'
  | 'number'
  | 'boolean'
  | 'bigint'
  | 'symbol'
  | 'nullish'
  | 'function'
  | 'primitive'
  | 'object'
  | 'unknown';

export interface FnFacts {
  arrow: boolean;
  async: boolean;
  generator: boolean;
  params: Param[];
  body: { kind: 'expr' | 'block'; hole: HoleId; hasVar: boolean };
  /** 함수 밖 지역 바인딩을 참조하지 않아 모듈 최상위로 올려도 됩니다. */
  closed: boolean;
}

/**
 * 매개변수입니다. `text` 는 `const <text> = 값;` 으로 그대로 쓸 수 있는 원본 조각입니다(타입 표기 포함 가능).
 * 최상위 기본값(`x = 1`)이나 나머지 매개변수(`...xs`)는 'complex' 로 주며, 그런 핸들러는 인라인하지 않습니다.
 */
export type Param =
  | { k: 'id'; name: string; text: string }
  | { k: 'obj'; props: { key: string; local: string }[] | null; text: string }
  | { k: 'arr'; elems: (string | null)[] | null; text: string }
  | { k: 'complex' };

/** 패턴 자리의 구문입니다. ts-pattern 의 `P` 의미는 코어가 해석합니다. */
export type Syn =
  | { k: 'lit'; v: string | number | boolean | bigint | null | undefined }
  /** 객체 패턴. 키는 문자열이거나, 심볼 값을 내는 계산된 키(구멍)입니다. */
  | { k: 'obj'; props: { key: string | { hole: HoleId; facts: HoleFacts }; value: Syn }[]; whole?: Whole }
  | { k: 'arr'; items: Syn[]; whole?: Whole }
  | { k: 'spread'; arg: Syn }
  | { k: 'P' }
  | { k: 'member'; obj: Syn; prop: string; whole?: Whole }
  | { k: 'call'; callee: Syn; args: Syn[]; whole?: Whole }
  | { k: 'hole'; id: HoleId; facts: HoleFacts }
  /** 프런트엔드가 해석할 수 없는 구문(계산된 키 등). 진단에 씁니다. */
  | { k: 'unsupported'; what: string; loc?: Loc; whole?: Whole };

/**
 * 그 구문 전체를 담은 원본 조각입니다. 코어가 이 구문을 정적으로 풀지 못하면(스프레드, 계산된 문자열 키 등)
 * 이 조각을 런타임 값 패턴으로 맞춥니다. 패턴 식은 그 자체로 ts-pattern 패턴을 만드는 코드이므로 의미가 같습니다.
 */
export interface Whole {
  id: HoleId;
  facts: HoleFacts;
}

export type Arm =
  | { k: 'with'; patterns: Syn[]; guard?: Syn; handler: Syn; loc?: Loc }
  | { k: 'when'; pred: Syn; handler: Syn; loc?: Loc };

export type Terminal =
  | { k: 'exhaustive'; handler?: Syn }
  | { k: 'otherwise'; handler: Syn }
  | { k: 'run' }
  /** 종결 메서드 없이 끝난 사슬입니다. 값을 버리는 문장 자리에서만 씁니다(맞는 핸들러만 부르고 끝). */
  | { k: 'none' };

/**
 * 식이 놓인 자리입니다.
 * - return: `return match(...)` 또는 화살표 함수의 식 본문
 * - assign: `const x = match(...)` 처럼 값을 변수 하나에 담는 자리(결과 변수 이름은 옵션으로 받음)
 * - statement: 값을 버리는 식 문장
 * - expression: 그 밖의 식 자리
 */
export type Position = 'return' | 'assign' | 'statement' | 'expression';

export interface MatchSite {
  /** 입력 식. 배열 리터럴(`match([a, b])`)이면 'arr', 그 밖에는 'hole' 입니다. */
  input: Syn;
  arms: Arm[];
  terminal: Terminal;
  position: Position;
  loc?: Loc;
}

export const holeName = (id: HoleId): string => `__patty_hole_${id}__`;
export const bodyName = (id: HoleId): string => `__patty_body_${id}__`;
