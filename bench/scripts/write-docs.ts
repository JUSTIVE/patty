/**
 * results/*.json 으로 docs/benchmarks.md(영어)·docs/benchmarks.ko.md(한국어)를 만듭니다.
 * 표는 결과 파일에서 채우고, 설명은 여기 적힌 글을 씁니다. 측정을 다시 한 뒤 이 스크립트만 다시 돌리면 됩니다.
 *   pnpm --filter @patty/bench docs
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const docs = join(root, '..', 'docs');
// 문서 머리에 적을 커밋: 측정한 코드의 커밋입니다(문서 커밋 자체가 아님).
const read = <T>(f: string): T => JSON.parse(readFileSync(join(root, 'results', f), 'utf8'));

interface Row { group: string; name: string; avgNsPerCall: number; samples: number[] }
interface Run { runtime: string; cpu: string; method: string; rows: Row[] }
const runs = { node: read<Run>('node.json'), bun: read<Run>('bun.json') };
const { rows: speed, checker } = read<{ rows: { label: string; msPerFile: number }[]; checker: { firstMs: number; changedMs: number } }>('build-speed.json');
const ck = { first: Math.round(checker.firstMs / 10) * 10, changed: Math.round(checker.changedMs) };
const size = read<{ rows: { label: string; minified: number; gzip: number }[]; swcWasmBytes: number | null }>('size.json');
const tsPatternVersion = JSON.parse(readFileSync(join(root, 'node_modules', 'ts-pattern', 'package.json'), 'utf8')).version;
const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const today = new Date().toISOString().slice(0, 10);

const SCENARIOS = ['literal', 'reducer', 'fsm', 'guards'] as const;
const VARIANTS = ['tsp', 'patty', 'patty-babel', 'patty-swc', 'iife-call', 'iife-inline', 'ternary', 'stmt', 'tree', 'hand'] as const;
const runtimeLabel = (rt: 'node' | 'bun') => runs[rt].runtime.replace(/^node v?/, 'Node ').replace(/^bun /, 'Bun ');

function cell(rt: 'node' | 'bun', sc: string, v: string): string {
  const rows = runs[rt].rows.filter((r) => r.group.startsWith(`${sc} `));
  const base = rows.find((r) => r.name === 'tsp')!.avgNsPerCall;
  const x = rows.find((r) => r.name === v);
  if (!x) return '—';
  const ns = x.avgNsPerCall;
  if (v === 'tsp') return ns.toFixed(0);
  const s = `${ns.toFixed(2)} (${(base / ns).toFixed(0)}×)`;
  return v.startsWith('patty') ? `**${s}**` : s;
}

function speedups(): { min: number; max: number; vsTree: number } {
  let min = Infinity, max = 0, vsTree = 0;
  for (const rt of ['node', 'bun'] as const) for (const sc of SCENARIOS) {
    const rows = runs[rt].rows.filter((r) => r.group.startsWith(`${sc} `));
    const get = (n: string) => rows.find((r) => r.name === n)?.avgNsPerCall;
    const tsp = get('tsp')!, tree = get('tree')!;
    for (const v of ['patty', 'patty-babel', 'patty-swc']) {
      const p = get(v);
      if (!p) continue;
      min = Math.min(min, tsp / p);
      max = Math.max(max, tsp / p);
      vsTree = Math.max(vsTree, Math.abs(p / tree - 1));
    }
  }
  return { min: Math.round(min), max: Math.round(max), vsTree: Math.ceil(vsTree * 100) };
}

function runtimeTable(): string {
  const head = `| | | ${VARIANTS.map((v) => `\`${v}\``).join(' | ')} |\n|---|---|${VARIANTS.map(() => '---').join('|')}|\n`;
  return head + SCENARIOS.flatMap((sc) => (['node', 'bun'] as const).map((rt, i) =>
    `| ${i === 0 ? `\`${sc}\`` : ''} | ${runtimeLabel(rt)} | ${VARIANTS.map((v) => cell(rt, sc, v)).join(' | ')} |`)).join('\n');
}

const t = {
  en: {
    title: '# Benchmarks',
    lang: 'English · [한국어](benchmarks.ko.md)',
    summary: (s: ReturnType<typeof speedups>) =>
      `Compiled \`match\` expressions run **${s.min}–${s.max}× faster** than the ts-pattern runtime in these scenarios, and stay within **±${s.vsTree}%** of a hand-written decision tree on both V8 and JavaScriptCore. The three frontends (oxc, Babel, SWC) produce equally fast code here.`,
    setup: '## Setup',
    setupBody: (cpu: string) => [
      `- Machine: ${cpu}`,
      `- Runtimes: ${runtimeLabel('node')} (V8), ${runtimeLabel('bun')} (JavaScriptCore)`,
      `- ts-pattern ${tsPatternVersion}, patty commit \`${commit}\`, measured ${today}`,
      '- Each variant is measured **in its own process**, three times; the table shows the median. Measuring variants one after another in one process favored whichever ran first (up to 2× on V8).',
      '- One iteration calls the variant on 1024 pre-generated inputs ([mitata](https://github.com/evanwashere/mitata)); numbers are nanoseconds per call.',
      '- Before timing, every variant except `hand` is checked to return exactly what ts-pattern returns on the same inputs.',
    ].join('\n'),
    scenarios: '## Scenarios',
    scenarioRows: [
      ['`literal`', '8 string literals → number, `.exhaustive()`'],
      ['`reducer`', 'Discriminated union with 7 actions, `P.select`, `P.select(key)`, `P.union`, `.otherwise()`'],
      ['`fsm`', "State machine on `match([state, event])` (a tuple input) with `P.not`, `P.when`, `P.select`, `P._`"],
      ['`guards`', 'Object patterns with `P.number.gte`, `P.nullish`, `P.when`, `P.string.startsWith`, `P.array(P.string)`, `P.not`'],
    ],
    variants: '## Variants',
    variantRows: [
      ['`tsp`', 'The ts-pattern runtime (baseline)'],
      ['`patty`', 'Compiled by patty with the oxc frontend (default)'],
      ['`patty-babel`', 'Compiled by patty with the Babel frontend'],
      ['`patty-swc`', 'Compiled by patty with the SWC Wasm plugin'],
      ['`iife-call`', 'Hand-written: conditions inlined, wrapped in an IIFE, handlers kept as functions and called'],
      ['`iife-inline`', 'Hand-written: like `iife-call` with handler bodies inlined'],
      ['`ternary`', 'Hand-written: a chain of ternaries'],
      ['`stmt`', 'Hand-written: an `if` chain in statement position'],
      ['`tree`', 'Hand-written: decision tree (`switch` on the discriminant, shared checks)'],
      ['`hand`', 'Idiomatic code a person would write. Drops checks ts-pattern makes (`in`, `typeof`), so it is an upper bound, not an equivalent'],
    ],
    results: '## Runtime: nanoseconds per call (speedup over ts-pattern)',
    build: '## Build speed',
    buildBody: 'Each frontend compiles the four scenario files 200 times; the table shows milliseconds per file. The scenarios need no type information, so the TypeScript checker never starts here.',
    checker: `The checker starts only when a file has a pattern whose shape depends on a value (for example \`.with({ role }, …)\` with a parameter \`role\`). Measured with the oxc frontend: the first such file costs about ${ck.first} ms (creating the language service), and each changed file after that about ${ck.changed} ms.`,
    buildLabels: { oxc: 'oxc (default)', babel: 'Babel', 'babel(patty 없이 파싱·출력만)': 'Babel, parse and print only (no patty)', 'swc(Wasm 플러그인)': 'SWC with the Wasm plugin', 'swc(플러그인 없이 타입 제거·출력만)': 'SWC, strip types and print only (no plugin)' } as Record<string, string>,
    buildNote: 'SWC hands every file to the Wasm plugin, so its cost applies to files that do not use ts-pattern too.',
    size: '## Runtime size',
    sizeBody: 'Code that ends up in your bundle, bundled with esbuild (minified, tree-shaken) and gzipped at level 9.',
    sizeLabels: { '@justive/patty-runtime 전부': '`@justive/patty-runtime`, everything (only files with runtime pattern fragments import it)', '@justive/patty-runtime matchPattern 만': '`@justive/patty-runtime`, `matchPattern` only', 'ts-pattern NonExhaustiveError 만': 'ts-pattern, `NonExhaustiveError` only (imported by `.exhaustive()`)', 'ts-pattern 전부': 'ts-pattern, everything' } as Record<string, string>,
    sizeCols: '| | Minified | gzip |',
    wasm: (mb: string) => `The SWC Wasm plugin is ${mb} MB (a build-time dependency only).`,
    caveats: '## Caveats',
    caveatsBody: [
      '- These are microbenchmarks on one machine. Real code mixes many call sites, which changes inlining and type feedback.',
      '- The scenarios use literal and `P.*` patterns. Patterns whose shape is only known at run time go through `@justive/patty-runtime` and are as slow as ts-pattern for that fragment; the SWC plugin, which has no type checker, also checks unknown dynamic values at run time.',
      '- `hand` is faster mostly because it skips checks that ts-pattern makes; patty keeps them so results match.',
    ].join('\n'),
    reproduce: '## Reproduce',
    cols: { variant: 'Variant', meaning: 'Output', scenario: 'Scenario', what: 'What it matches', label: 'Build', ms: 'ms per file' },
  },
  ko: {
    title: '# 벤치마크',
    lang: '[English](benchmarks.md) · 한국어',
    summary: (s: ReturnType<typeof speedups>) =>
      `이 시나리오들에서 컴파일한 \`match\` 식은 ts-pattern 런타임보다 **${s.min}~${s.max}배 빠르고**, V8·JavaScriptCore 모두 손으로 쓴 결정 트리와 **±${s.vsTree}%** 안입니다. 세 프런트엔드(oxc·Babel·SWC)의 출력은 여기서 똑같이 빠릅니다.`,
    setup: '## 측정 환경',
    setupBody: (cpu: string) => [
      `- 기계: ${cpu}`,
      `- 런타임: ${runtimeLabel('node')}(V8), ${runtimeLabel('bun')}(JavaScriptCore)`,
      `- ts-pattern ${tsPatternVersion}, patty 커밋 \`${commit}\`, 측정일 ${today}`,
      '- 변형마다 **별도 프로세스**에서 3번 재고 중앙값을 적습니다. 한 프로세스에서 이어 재면 먼저 잰 변형이 유리해졌습니다(V8 에서 최대 2배).',
      '- 한 번 반복에 미리 만든 입력 1024개로 변형을 부릅니다([mitata](https://github.com/evanwashere/mitata)). 숫자는 호출당 나노초입니다.',
      '- 재기 전에 `hand` 를 뺀 모든 변형이 같은 입력에서 ts-pattern 과 똑같은 결과를 내는지 확인합니다.',
    ].join('\n'),
    scenarios: '## 시나리오',
    scenarioRows: [
      ['`literal`', '문자열 리터럴 8개 → 숫자, `.exhaustive()`'],
      ['`reducer`', '액션 7종 판별 유니온, `P.select`·`P.select(key)`·`P.union`, `.otherwise()`'],
      ['`fsm`', '`match([state, event])`(튜플 입력) 상태 기계, `P.not`·`P.when`·`P.select`·`P._`'],
      ['`guards`', '객체 패턴 + `P.number.gte`·`P.nullish`·`P.when`·`P.string.startsWith`·`P.array(P.string)`·`P.not`'],
    ],
    variants: '## 변형',
    variantRows: [
      ['`tsp`', 'ts-pattern 런타임(기준)'],
      ['`patty`', 'patty 가 oxc 프런트엔드(기본)로 컴파일한 출력'],
      ['`patty-babel`', 'patty 가 Babel 프런트엔드로 컴파일한 출력'],
      ['`patty-swc`', 'patty 가 SWC Wasm 플러그인으로 컴파일한 출력'],
      ['`iife-call`', '손으로 쓴 것: 조건을 펼치고 IIFE 로 감싸며 핸들러는 함수로 두고 호출'],
      ['`iife-inline`', '손으로 쓴 것: `iife-call` 에서 핸들러 본문을 인라인'],
      ['`ternary`', '손으로 쓴 것: 삼항 사슬'],
      ['`stmt`', '손으로 쓴 것: 문장 자리의 `if` 사슬'],
      ['`tree`', '손으로 쓴 것: 결정 트리(판별 값 `switch`, 공통 검사 묶기)'],
      ['`hand`', '사람이 쓰는 관용 코드. ts-pattern 이 하는 검사(`in`·`typeof`)를 버려 상한선일 뿐 같은 의미는 아님'],
    ],
    results: '## 런타임: 호출당 나노초(괄호는 ts-pattern 대비 배율)',
    build: '## 빌드 속도',
    buildBody: '프런트엔드마다 시나리오 파일 4개를 200번씩 컴파일한 파일당 평균(ms)입니다. 시나리오에는 타입 정보가 필요한 패턴이 없어 TypeScript 검사기가 뜨지 않습니다.',
    checker: `검사기는 값에 따라 모양이 정해지는 패턴(예: 매개변수 \`role\` 을 쓴 \`.with({ role }, …)\`)이 있는 파일에서만 뜹니다. oxc 프런트엔드로 잰 값: 그런 파일을 처음 만나면 약 ${ck.first}ms(언어 서비스 생성), 그 뒤 바뀐 파일마다 약 ${ck.changed}ms 입니다.`,
    buildLabels: { oxc: 'oxc(기본)', babel: 'Babel', 'babel(patty 없이 파싱·출력만)': 'Babel 파싱·출력만(patty 없이)', 'swc(Wasm 플러그인)': 'SWC + Wasm 플러그인', 'swc(플러그인 없이 타입 제거·출력만)': 'SWC 타입 제거·출력만(플러그인 없이)' } as Record<string, string>,
    buildNote: 'SWC 는 모든 파일을 Wasm 플러그인에 넘기므로, ts-pattern 을 쓰지 않는 파일에도 그 비용이 듭니다.',
    size: '## 런타임 크기',
    sizeBody: '번들에 들어가는 코드를 esbuild 로 묶고(압축·트리 셰이킹) gzip -9 로 잰 크기입니다.',
    sizeLabels: { '@justive/patty-runtime 전부': '`@justive/patty-runtime` 전부(런타임 패턴 조각이 있는 파일만 import)', '@justive/patty-runtime matchPattern 만': '`@justive/patty-runtime` 의 `matchPattern` 만', 'ts-pattern NonExhaustiveError 만': 'ts-pattern 의 `NonExhaustiveError` 만(`.exhaustive()` 가 import)', 'ts-pattern 전부': 'ts-pattern 전부' } as Record<string, string>,
    sizeCols: '| | 압축 | gzip |',
    wasm: (mb: string) => `SWC Wasm 플러그인은 ${mb}MB 입니다(빌드 때만 씀).`,
    caveats: '## 주의',
    caveatsBody: [
      '- 한 기계에서 잰 마이크로벤치마크입니다. 실제 코드는 여러 호출 자리가 섞여 인라인·타입 피드백이 달라집니다.',
      '- 시나리오는 리터럴과 `P.*` 패턴입니다. 모양을 실행 때만 아는 패턴은 그 조각만 `@justive/patty-runtime` 으로 맞추며 그 부분은 ts-pattern 만큼 느립니다. 타입 검사기가 없는 SWC 플러그인은 모르는 동적 값도 실행 때 확인합니다.',
      '- `hand` 가 빠른 까닭은 대부분 ts-pattern 이 하는 검사를 버리기 때문입니다. patty 는 결과를 맞추려고 그 검사를 지킵니다.',
    ].join('\n'),
    reproduce: '## 다시 재기',
    cols: { variant: '변형', meaning: '출력', scenario: '시나리오', what: '맞추는 것', label: '빌드', ms: '파일당 ms' },
  },
};

for (const [lang, x] of Object.entries(t)) {
  const s = speedups();
  const table = (rows: string[][], h: [string, string]) => `| ${h[0]} | ${h[1]} |\n|---|---|\n${rows.map((r) => `| ${r[0]} | ${r[1]} |`).join('\n')}`;
  const doc = [
    x.title, '', x.lang, '', x.summary(s), '',
    x.setup, '', x.setupBody(runs.node.cpu), '',
    x.scenarios, '', table(x.scenarioRows, [x.cols.scenario, x.cols.what]), '',
    x.variants, '', table(x.variantRows, [x.cols.variant, x.cols.meaning]), '',
    x.results, '', runtimeTable(), '',
    x.build, '', x.buildBody, '',
    `| ${x.cols.label} | ${x.cols.ms} |\n|---|---|\n${speed.map((r) => `| ${x.buildLabels[r.label] ?? r.label} | ${r.msPerFile.toFixed(2)} |`).join('\n')}`, '',
    x.buildNote, '', x.checker, '',
    x.size, '', x.sizeBody, '',
    `${x.sizeCols}\n|---|---|---|\n${size.rows.map((r) => `| ${x.sizeLabels[r.label] ?? r.label} | ${(r.minified / 1024).toFixed(1)} KB | ${(r.gzip / 1024).toFixed(2)} KB |`).join('\n')}`, '',
    size.swcWasmBytes ? x.wasm((size.swcWasmBytes / 1024 / 1024).toFixed(1)) : '', '',
    x.caveats, '', x.caveatsBody, '',
    x.reproduce, '',
    '```sh',
    'pnpm install',
    'pnpm build:swc',
    'pnpm --filter @patty/bench docs   # ~25 min: compile with oxc·Babel·SWC, measure, rewrite this file',
    '```', '',
  ].join('\n');
  writeFileSync(join(docs, lang === 'en' ? 'benchmarks.md' : 'benchmarks.ko.md'), doc);
  console.log(`docs/${lang === 'en' ? 'benchmarks.md' : 'benchmarks.ko.md'} 를 썼습니다.`);
}
