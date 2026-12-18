//! 프런트엔드와 코어의 경계(packages/core/src/syntax.ts 와 같음).

use std::rc::Rc;

pub type HoleId = usize;

#[derive(Clone, Debug, Default)]
pub struct Loc {
    pub line: usize,
    pub column: usize,
}

/// 값 종류입니다. SWC 에는 타입 검사기가 없어 대부분 None(모름)이고, 같은 파일의 리터럴 const·enum 만 압니다.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ValueKind {
    String,
    Number,
    Boolean,
    BigInt,
    Symbol,
    Nullish,
    Function,
    Primitive,
    Object,
    Unknown,
}

#[derive(Clone, Debug)]
pub enum Param {
    Id { name: String, text: String },
    Obj { props: Option<Vec<(String, String)>>, text: String },
    Arr { elems: Option<Vec<Option<String>>>, text: String },
    Complex,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BodyKind {
    Expr,
    Block,
}

#[derive(Clone, Debug)]
pub struct FnFacts {
    pub arrow: bool,
    pub is_async: bool,
    pub generator: bool,
    pub params: Vec<Param>,
    pub body_kind: BodyKind,
    pub body_hole: HoleId,
    pub has_var: bool,
    pub closed: bool,
}

#[derive(Clone, Debug, Default)]
pub struct HoleFacts {
    pub pure: bool,
    pub func: Option<Rc<FnFacts>>,
    pub value_kind: Option<ValueKind>,
    pub has_await_or_yield: bool,
    pub loc: Option<Loc>,
}

#[derive(Clone, Debug)]
pub struct Whole {
    pub id: HoleId,
    pub facts: Rc<HoleFacts>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum LitV {
    Str(String),
    Num(f64),
    Bool(bool),
    /// 십진수 문자열(부호 포함)
    BigInt(String),
    Null,
    Undefined,
}

#[derive(Clone, Debug)]
pub enum ObjKey {
    Name(String),
    Hole { id: HoleId, facts: Rc<HoleFacts> },
}

#[derive(Clone, Debug)]
pub enum Syn {
    Lit(LitV),
    Obj { props: Vec<(ObjKey, Syn)>, whole: Option<Whole> },
    Arr { items: Vec<Syn>, whole: Option<Whole> },
    Spread(Box<Syn>),
    P,
    Member { obj: Box<Syn>, prop: String, whole: Option<Whole> },
    Call { callee: Box<Syn>, args: Vec<Syn>, whole: Option<Whole> },
    Hole { id: HoleId, facts: Rc<HoleFacts> },
    Unsupported { what: String, whole: Option<Whole> },
}

impl Syn {
    pub fn whole(&self) -> Option<&Whole> {
        match self {
            Syn::Obj { whole, .. } | Syn::Arr { whole, .. } | Syn::Member { whole, .. } | Syn::Call { whole, .. } | Syn::Unsupported { whole, .. } => whole.as_ref(),
            _ => None,
        }
    }
}

#[derive(Clone, Debug)]
pub enum Arm {
    With {
        patterns: Vec<Syn>,
        guard: Option<Syn>,
        /// 가운데 인자가 가드인지 패턴인지 빌드 때 모름(타입 정보 없음): ts-pattern 처럼 실행 때 typeof 로 가릅니다.
        ambiguous: Option<Syn>,
        handler: Syn,
    },
    When { pred: Syn, handler: Syn },
}

#[derive(Clone, Debug)]
pub enum Terminal {
    Exhaustive(Option<Syn>),
    Otherwise(Syn),
    Run,
    None,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Position {
    Return,
    Assign,
    Statement,
    Expression,
}

#[derive(Clone, Debug)]
pub struct MatchSite {
    pub input: Syn,
    pub arms: Vec<Arm>,
    pub terminal: Terminal,
    pub position: Position,
    pub loc: Option<Loc>,
}

pub fn hole_name(id: HoleId) -> String {
    format!("__patty_hole_{id}__")
}

pub fn body_name(id: HoleId) -> String {
    format!("__patty_body_{id}__")
}

#[derive(Clone, Debug)]
pub struct PattyError {
    pub code: &'static str,
    pub message: String,
    pub loc: Option<Loc>,
}

impl PattyError {
    pub fn new(code: &'static str, message: impl Into<String>, loc: Option<Loc>) -> Self {
        PattyError { code, message: message.into(), loc }
    }
}
