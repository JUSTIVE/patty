/**
 * 타입 사실 제공자입니다. 프런트엔드가 (파일, 시작·끝 오프셋)으로 물으면 TypeScript 타입 검사기로 답합니다.
 *
 * 파서와 상관없이 위치로만 묻기 때문에 Babel·oxc·SWC 플러그인이 같은 제공자를 씁니다.
 * 프런트엔드는 자기가 파싱한 코드를 `setFile` 로 먼저 넘겨야 합니다. 그래야 오프셋이 맞습니다.
 * (앞선 변환이 소스를 바꿨어도 그 코드 기준으로 다시 검사합니다.)
 *
 * 언어 서비스는 처음 물을 때 만듭니다. 동적 패턴이 없는 파일은 타입 검사 비용을 내지 않습니다.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';
import type { ValueKind } from '@justive/patty-core';

export interface TypeProvider {
  /** 프런트엔드가 파싱한 코드를 등록합니다. */
  setFile(fileName: string, code: string): void;
  /** [start, end) 구간 식의 값 종류입니다. 구간에 맞는 식이 없으면 'unknown' 입니다. */
  valueKind(fileName: string, start: number, end: number): ValueKind;
}

export interface TypeProviderOptions {
  /** tsconfig.json 경로입니다. files 를 주지 않으면 필수입니다. */
  tsconfig?: string;
  /** 시험용 메모리 파일입니다. 주면 tsconfig 없이 compilerOptions 로 프로그램을 만듭니다. */
  files?: Record<string, string>;
  compilerOptions?: ts.CompilerOptions;
}

export class TypeProviderError extends Error {}

export function createTypeProvider(options: TypeProviderOptions): TypeProvider {
  const overlay = new Map<string, { text: string; version: number }>();
  for (const [name, text] of Object.entries(options.files ?? {})) overlay.set(resolve(name), { text, version: 0 });
  let service: ts.LanguageService | undefined;

  const getService = (): ts.LanguageService => {
    if (service) return service;
    let rootNames: string[];
    let compilerOptions: ts.CompilerOptions;
    if (options.files) {
      rootNames = [...overlay.keys()];
      compilerOptions = { strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, skipLibCheck: true, ...options.compilerOptions };
    } else {
      const configPath = options.tsconfig && resolve(options.tsconfig);
      if (!configPath || !existsSync(configPath)) {
        throw new TypeProviderError(`patty 는 동적 패턴을 풀 때 타입 정보가 필요합니다. tsconfig 를 찾지 못했습니다: ${options.tsconfig ?? '(지정 안 됨)'}`);
      }
      const read = ts.readConfigFile(configPath, ts.sys.readFile);
      if (read.error) throw new TypeProviderError(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'));
      const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(configPath));
      rootNames = parsed.fileNames;
      compilerOptions = parsed.options;
    }
    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => [...new Set([...rootNames, ...overlay.keys()])],
      getScriptVersion: (f) => String(overlay.get(resolve(f))?.version ?? 0),
      getScriptSnapshot: (f) => {
        const o = overlay.get(resolve(f));
        if (o) return ts.ScriptSnapshot.fromString(o.text);
        return existsSync(f) ? ts.ScriptSnapshot.fromString(readFileSync(f, 'utf8')) : undefined;
      },
      getCurrentDirectory: () => process.cwd(),
      getCompilationSettings: () => compilerOptions,
      getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
      fileExists: (f) => overlay.has(resolve(f)) || ts.sys.fileExists(f),
      readFile: (f) => overlay.get(resolve(f))?.text ?? ts.sys.readFile(f),
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
    };
    service = ts.createLanguageService(host, ts.createDocumentRegistry());
    return service;
  };

  return {
    setFile(fileName, code) {
      const key = resolve(fileName);
      const prev = overlay.get(key);
      if (prev?.text === code) return;
      overlay.set(key, { text: code, version: (prev?.version ?? 0) + 1 });
    },
    valueKind(fileName, start, end) {
      const program = getService().getProgram();
      const sf = program?.getSourceFile(resolve(fileName));
      if (!program || !sf) return 'unknown';
      const node = findNode(sf, start, end);
      if (!node) return 'unknown';
      const checker = program.getTypeChecker();
      return kindOf(checker, checker.getTypeAtLocation(node));
    },
  };
}

function findNode(sf: ts.SourceFile, start: number, end: number): ts.Node | undefined {
  let found: ts.Node | undefined;
  const visit = (n: ts.Node) => {
    if (n.getStart(sf) <= start && n.end >= end) {
      if (n.getStart(sf) === start && n.end === end) found = n;
      ts.forEachChild(n, visit);
    }
  };
  visit(sf);
  return found;
}

const EQ_SAFE = new Set<ValueKind>(['string', 'boolean', 'bigint', 'symbol', 'function']);

/** 타입 하나를 ValueKind 로 접습니다. 유니온은 구성원을 합칩니다. */
export function kindOf(checker: ts.TypeChecker, type: ts.Type): ValueKind {
  const F = ts.TypeFlags;
  if (type.flags & F.TypeParameter) {
    const c = checker.getBaseConstraintOfType(type);
    return c && c !== type ? kindOf(checker, c) : 'unknown';
  }
  if (type.isUnion()) {
    const kinds = new Set(type.types.map((t) => kindOf(checker, t)));
    if (kinds.has('unknown')) return 'unknown';
    if (kinds.has('object')) return 'object';
    if (kinds.size === 1) return [...kinds][0]!;
    if (kinds.has('number') || kinds.has('primitive')) return 'primitive';
    // ===-안전 종류들 + nullish 의 합은 === 로 비교해도 Object.is 와 같습니다.
    if ([...kinds].every((k) => EQ_SAFE.has(k) || k === 'nullish')) return kinds.has('nullish') ? 'nullish' : 'primitive';
    return 'primitive';
  }
  if (type.flags & (F.Any | F.Unknown | F.Never)) return 'unknown';
  if (type.flags & F.StringLike) return 'string';
  if (type.flags & F.NumberLike) return 'number';
  if (type.flags & F.BooleanLike) return 'boolean';
  if (type.flags & F.BigIntLike) return 'bigint';
  if (type.flags & F.ESSymbolLike) return 'symbol';
  if (type.flags & (F.Null | F.Undefined | F.Void)) return 'nullish';
  // ts-pattern 은 객체인지보다 먼저 [P.matcher] 를 봅니다. 그 프로토콜을 구현한 값(정적 메서드로 구현한 클래스 포함)은
  // 사용자 정의 matcher 라 빌드 때 풀 수 없습니다.
  if (type.flags & F.Object && checker.getPropertiesOfType(type).some((p) => String(p.escapedName).startsWith('__@matcher@'))) return 'object';
  // 호출·생성 시그니처가 있는 값은 런타임에 typeof 'function' 이라 ts-pattern 이 객체 패턴으로 보지 않습니다.
  if (type.flags & F.Object && (type.getCallSignatures().length > 0 || type.getConstructSignatures().length > 0)) return 'function';
  return 'object';
}
