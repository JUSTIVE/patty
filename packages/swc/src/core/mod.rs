//! patty 코어의 Rust 이식입니다(packages/core 의 TypeScript 와 같은 알고리즘).
//! 출력은 문자열이며 원본 조각 자리는 hole_name(id)·body_name(id) 로 표시하고, 프런트엔드가 다시 끼웁니다.
//! 의미가 같은지는 packages/testkit 의 종단 시험·퍼징이 TypeScript 코어와 같은 기준(ts-pattern)으로 확인합니다.

pub mod codegen;
pub mod pattern;
pub mod syn;
