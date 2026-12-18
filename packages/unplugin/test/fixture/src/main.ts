import { match, P } from 'ts-pattern';

export enum Kind { Circle = 'circle', Square = 'square' }

type Shape = { kind: Kind.Circle; r: number } | { kind: Kind.Square; side: number } | { kind: 'other' };

export function area(s: Shape): number {
  return match(s)
    .with({ kind: Kind.Circle, r: P.select() }, (r) => Math.PI * r * r)
    .with({ kind: Kind.Square, side: P.select() }, (side) => side * side)
    .otherwise(() => 0);
}

export const label = (s: Shape) => `[${match(s.kind).with(Kind.Circle, () => 'o').with(Kind.Square, () => '#').otherwise(() => '?')}]`;

export function legacy(x: unknown) {
  // patty-ignore
  const r = match(x).with(P.string, (s) => s.length).otherwise(() => -1);
  return r;
}

export const strict = (x: 'a' | 'b') => match(x).with('a', () => 1).with('b', () => 2).exhaustive();
