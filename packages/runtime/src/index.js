/**
 * @justive/patty-runtime — 빌드 때 모양을 알 수 없는 패턴(런타임 값)을 맞추는 도우미입니다.
 * patty 는 이런 조각만 여기에 맡기고 나머지는 컴파일합니다.
 *
 * matchPattern·getSelectionKeys 는 ts-pattern 5.9.2 의 src/internals/helpers.ts 를 옮긴 것입니다.
 *
 * MIT License
 * Copyright (c) 2021 Gabriel Vergnaud
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
 * associated documentation files (the "Software"), to deal in the Software without restriction, including
 * without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the
 * following conditions: The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED.
 */

const matcher = Symbol.for('@ts-pattern/matcher');
const isVariadic = Symbol.for('@ts-pattern/isVariadic');

const isObject = (value) => Boolean(value && typeof value === 'object');
const isMatcher = (x) => x && !!x[matcher];
const isOptionalPattern = (x) => isMatcher(x) && x[matcher]().matcherType === 'optional';
const noop = () => {};

/** ts-pattern 과 같은 의미로 value 가 pattern 에 맞는지 봅니다. 고른 값은 select(key, value) 로 알립니다. */
export function matchPattern(pattern, value, select = noop) {
  if (isMatcher(pattern)) {
    const m = pattern[matcher]();
    const { matched, selections } = m.match(value);
    if (matched && selections) Object.keys(selections).forEach((key) => select(key, selections[key]));
    return matched;
  }
  if (isObject(pattern)) {
    if (!isObject(value)) return false;
    if (Array.isArray(pattern)) {
      if (!Array.isArray(value)) return false;
      const startPatterns = [];
      const endPatterns = [];
      const variadicPatterns = [];
      for (const i of pattern.keys()) {
        const sub = pattern[i];
        if (isMatcher(sub) && sub[isVariadic]) variadicPatterns.push(sub);
        else if (variadicPatterns.length) endPatterns.push(sub);
        else startPatterns.push(sub);
      }
      if (variadicPatterns.length) {
        if (variadicPatterns.length > 1) {
          throw new Error('Pattern error: Using `...P.array(...)` several times in a single pattern is not allowed.');
        }
        if (value.length < startPatterns.length + endPatterns.length) return false;
        const startValues = value.slice(0, startPatterns.length);
        const endValues = endPatterns.length === 0 ? [] : value.slice(-endPatterns.length);
        const middleValues = value.slice(startPatterns.length, endPatterns.length === 0 ? Infinity : -endPatterns.length);
        return (
          startPatterns.every((p, i) => matchPattern(p, startValues[i], select)) &&
          endPatterns.every((p, i) => matchPattern(p, endValues[i], select)) &&
          matchPattern(variadicPatterns[0], middleValues, select)
        );
      }
      return pattern.length === value.length ? pattern.every((p, i) => matchPattern(p, value[i], select)) : false;
    }
    return Reflect.ownKeys(pattern).every((k) => {
      const sub = pattern[k];
      return (k in value || isOptionalPattern(sub)) && matchPattern(sub, value[k], select);
    });
  }
  return Object.is(value, pattern);
}

/** 패턴이 P.optional 인지입니다(객체 키가 없어도 통과시킬지 정할 때 씀). */
export function isOptional(pattern) {
  return Boolean(isOptionalPattern(pattern));
}

/** ts-pattern 의 getSelectionKeys 와 같습니다(P.union·P.optional·빈 P.array 가 키를 미리 채울 때 씀). */
export function getSelectionKeys(pattern) {
  if (isObject(pattern)) {
    if (isMatcher(pattern)) return pattern[matcher]().getSelectionKeys?.() ?? [];
    if (Array.isArray(pattern)) return pattern.flatMap(getSelectionKeys);
    return Object.values(pattern).flatMap(getSelectionKeys);
  }
  return [];
}
