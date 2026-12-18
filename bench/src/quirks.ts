import { match, P } from 'ts-pattern';
const log = (k: string, v: unknown) => console.log(k.padEnd(34), JSON.stringify(v, (_, x) => (Object.is(x, -0) ? '-0' : typeof x === 'number' && isNaN(x) ? 'NaN' : x)));
// 1. union 안에서 실패한 대안의 선택이 새는가
log('union 선택 누출', match<any>({ a: 1, b: 2 }).with(P.union({ a: P.select('x'), b: 3 }, { b: 2 }), (s) => s).otherwise(() => 'none'));
// 2. 여러 패턴 with 에서 선택 누출
log('다중 패턴 with 선택 누출', match<any>({ a: 1, b: 2 }).with({ a: P.select('x'), b: 3 }, { b: 2 }, (s) => s).otherwise(() => 'none'));
// 3. Object.is: -0, NaN
log('0 패턴에 -0', match<any>(-0).with(0, () => 'zero').otherwise(() => 'other'));
log('NaN 패턴에 NaN', match<any>(NaN).with(NaN, () => 'nan').otherwise(() => 'other'));
// 4. 함수는 객체 패턴에 안 맞음, 배열은 맞음
const fn = Object.assign(() => 0, { type: 'x' });
log('함수 + {type}', match<any>(fn).with({ type: 'x' }, () => 'obj').otherwise(() => 'other'));
log('배열 + {length:2}', match<any>([1, 2]).with({ length: 2 }, () => 'obj').otherwise(() => 'other'));
// 5. 프로토타입 체인 속성(in)
log('프로토타입 속성', match<any>(Object.create({ type: 'x' })).with({ type: 'x' }, () => 'hit').otherwise(() => 'other'));
// 6. 패턴 인자는 이미 맞은 뒤에도 평가되는가
let evals = 0; const pat = () => (evals++, 'b');
match<any>('a').with('a', () => 1).with(pat(), () => 2).otherwise(() => 3);
log('맞은 뒤 패턴 인자 평가 횟수', evals);
// 7. getter 읽기 횟수
let reads = 0; const g = { get type() { reads++; return 'z'; } };
match<any>(g).with({ type: 'a' }, () => 1).with({ type: 'b' }, () => 2).with({ type: 'z' }, () => 3).otherwise(() => 0);
log('getter 읽기 횟수(3갈래)', reads);
// 8. P.array 선택은 배열로 모임
log('P.array 선택', match<any>([{ id: 1 }, { id: 2 }]).with(P.array({ id: P.select() }), (s) => s).otherwise(() => 0));
log('빈 배열 P.array 선택', match<any>([]).with(P.array({ id: P.select() }), (s) => s).otherwise(() => 0));
// 9. 가드 인자는 선택이 아니라 입력
log('with(p, guard, h) 가드 인자', match<any>({ a: 5 }).with({ a: P.select() }, (v: any) => typeof v === 'object', () => 'guard got input').otherwise(() => 'guard got selection'));
// 10. 심볼 키
const S = Symbol('s');
log('심볼 키 패턴', match<any>({ [S]: 1 }).with({ [S]: 1 }, () => 'hit').otherwise(() => 'other'));
