/**
 * 벤치 시나리오 공통 틀입니다.
 *
 * 변형(variant) 이름은 컴파일러가 낼 수 있는 출력 전략을 뜻합니다.
 * - tsp: ts-pattern 런타임 그대로(기준선)
 * - iife-call: 식 자리를 IIFE 로 감싸고 핸들러 화살표 함수를 그대로 둔 채 호출합니다. 가장 단순한 충실 변환입니다.
 * - iife-inline: IIFE 는 두되 핸들러 본문을 인라인합니다.
 * - ternary: 삼항 연산자 사슬로 식 자리에 그대로 둡니다(핸들러가 식 본문일 때만).
 * - stmt: 문장 자리(return/const 초기화)로 내려 if 사슬로 씁니다. 의미는 ts-pattern 과 같습니다.
 * - tree: stmt 에 결정 트리(판별 값 한 번 읽기 + switch, 중복 검사 제거)를 더합니다. 의미는 같습니다.
 * - hand: 사람이 쓰는 관용적 switch 입니다. ts-pattern 의미(in·isObject 검사)를 일부 버려 상한선 구실만 합니다.
 */
export interface Scenario<I = any, O = any> {
  name: string;
  description: string;
  makeInputs(rng: () => number, n: number): I[];
  variants: Record<string, (input: I) => O>;
  /** hand 처럼 의미가 다를 수 있는 변형은 결과 비교에서 뺍니다. */
  skipVerify?: string[];
}

/** 시드 고정 난수(mulberry32)입니다. 실행마다 같은 입력을 만듭니다. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const pick = <T>(rng: () => number, xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)]!;
