import type { Loc } from './syntax.ts';

/**
 * 진단 코드입니다. 엄격 모드에서는 모두 빌드 에러입니다.
 * - PATTY001: match 사슬이 한 식으로 이어지지 않음
 * - PATTY002: 원시값인지 알 수 없는 동적 패턴·선택 키
 * - PATTY003: 스프레드 인자
 * - PATTY004: P·match 를 다른 이름에 담아 씀
 * - PATTY005: 지원하지 않는 API·구문
 * - PATTY006: IIFE 로만 풀 수 있는 자리(매개변수 기본값·클래스 필드)에 await·yield 가 있음
 */
export type DiagnosticCode = 'PATTY001' | 'PATTY002' | 'PATTY003' | 'PATTY004' | 'PATTY005' | 'PATTY006';

export interface Diagnostic {
  code: DiagnosticCode;
  message: string;
  loc?: Loc;
}

export class PattyError extends Error {
  readonly diagnostic: Diagnostic;
  constructor(code: DiagnosticCode, message: string, loc?: Loc) {
    super(`${code}: ${message}`);
    this.diagnostic = { code, message, loc };
  }
}

export function formatDiagnostic(d: Diagnostic): string {
  const where = d.loc ? `${d.loc.file ?? '<입력>'}:${d.loc.line}:${d.loc.column} ` : '';
  return `${where}${d.code} ${d.message}`;
}
