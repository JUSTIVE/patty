//! 패턴 정규화(packages/core/src/pattern.ts 와 같음). `P.*` 사슬을 작은 원시 패턴 집합으로 풉니다.

use std::rc::Rc;

use super::syn::{HoleFacts, HoleId, LitV, Loc, ObjKey, PattyError, Syn, ValueKind};

pub const ANON: &str = "@ts-pattern/anonymous-select-key";

#[derive(Clone, Debug)]
pub struct Ref {
    pub id: HoleId,
    pub facts: Rc<HoleFacts>,
}

#[derive(Clone, Debug)]
pub enum Arg {
    Lit(LitV),
    Ref(Ref),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Eq {
    Strict,
    ObjectIs,
}

#[derive(Clone, Debug)]
pub enum PKey {
    Name(String),
    Sym(Ref),
}

#[derive(Clone, Debug)]
pub enum Pat {
    Any,
    Lit(LitV),
    Value(Ref, Eq),
    /// 빌드 때 모양을 모르는 패턴: @justive/patty-runtime 의 matchPattern 으로 맞춥니다.
    Runtime(Ref),
    /// 타입 정보가 없어 원시값인지 패턴인지 모르는 값: 원시값이면 Object.is, 아니면 런타임으로 맞춥니다(SWC).
    MaybePrim(Ref),
    /// ref 가 undefined 면 늘 맞고, 아니면 p 를 맞춥니다(P.select 하위 패턴 자리의 런타임 값).
    IfDefined(Ref, Box<Pat>),
    Typeof(&'static str),
    Nullish,
    NonNullable,
    Obj(Vec<(PKey, Pat)>),
    Tuple(Vec<Pat>),
    Array(Option<Box<Pat>>),
    VTuple { start: Vec<Pat>, rest: Box<Pat>, end: Vec<Pat> },
    Set(Option<Box<Pat>>),
    Map(Option<(Box<Pat>, Box<Pat>)>),
    Record(Box<Pat>, Box<Pat>),
    Guard(Ref),
    InstanceOf(Ref),
    Check(&'static str, Vec<Arg>),
    And(Vec<Pat>),
    Or(Vec<Pat>),
    Not(Box<Pat>),
    Select(String, Option<Box<Pat>>),
    Optional(Box<Pat>),
    Shape(Box<Pat>),
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Chain {
    None,
    Basic,
    Str,
    Num,
    Big,
    Array,
}

enum PVal {
    Ns,
    Fn { name: String, recv: Option<(Pat, Chain)> },
    Pat(Pat, Chain),
}

type R<T> = Result<T, PattyError>;

fn err<T>(code: &'static str, msg: impl Into<String>, loc: &Option<Loc>) -> R<T> {
    Err(PattyError::new(code, msg, loc.clone()))
}

/// 패턴을 정규화합니다. 정적으로 못 푸는 구문에 원본 조각(whole)이 있으면 그 조각을 런타임 패턴으로 바꾸고 fallback 에 알립니다.
pub fn normalize(syn: &Syn, loc: &Option<Loc>, fallback: &mut dyn FnMut(HoleId), runtime: bool) -> R<Pat> {
    let r = eval(syn, loc, fallback, runtime).and_then(|v| match v {
        PVal::Pat(p, _) => Ok(p),
        PVal::Fn { name, .. } => err("PATTY005", format!("P 의 함수 `{name}` 를 호출하지 않고 패턴 자리에 썼습니다."), loc),
        PVal::Ns => err("PATTY005", "P 를 호출하지 않고 패턴 자리에 썼습니다.", loc),
    });
    match r {
        Err(e) => match syn.whole() {
            Some(w) if runtime => {
                fallback(w.id);
                Ok(Pat::Runtime(Ref { id: w.id, facts: w.facts.clone() }))
            }
            _ => Err(e),
        },
        ok => ok,
    }
}

fn pat(p: Pat, c: Chain) -> PVal {
    PVal::Pat(p, c)
}

fn eval(syn: &Syn, loc: &Option<Loc>, fb: &mut dyn FnMut(HoleId), rt: bool) -> R<PVal> {
    match syn {
        Syn::Lit(v) => Ok(pat(Pat::Lit(v.clone()), Chain::None)),
        Syn::Obj { props, .. } => {
            let mut out = Vec::new();
            for (k, v) in props {
                out.push((obj_key(k, loc)?, normalize(v, loc, fb, rt)?));
            }
            Ok(pat(Pat::Obj(own_keys_order(out)), Chain::None))
        }
        Syn::Arr { items, .. } => {
            let spreads = items.iter().filter(|i| matches!(i, Syn::Spread(_))).count();
            if spreads == 0 {
                let mut out = Vec::new();
                for i in items {
                    out.push(normalize(i, loc, fb, rt)?);
                }
                return Ok(pat(Pat::Tuple(out), Chain::None));
            }
            if spreads > 1 {
                return err("PATTY005", "`...P.array(...)` 를 한 튜플 패턴에 두 번 이상 쓸 수 없습니다(ts-pattern 도 오류).", loc);
            }
            let at = items.iter().position(|i| matches!(i, Syn::Spread(_))).unwrap();
            let Syn::Spread(arg) = &items[at] else { unreachable!() };
            let PVal::Pat(rest, Chain::Array) = eval(arg, loc, fb, rt)? else {
                return err("PATTY005", "튜플 패턴에서는 `...P.array(...)` 만 펼칠 수 있습니다.", loc);
            };
            let mut start = Vec::new();
            for i in &items[..at] {
                start.push(normalize(i, loc, fb, rt)?);
            }
            let mut end = Vec::new();
            for i in &items[at + 1..] {
                end.push(normalize(i, loc, fb, rt)?);
            }
            Ok(pat(Pat::VTuple { start, rest: Box::new(rest), end }, Chain::None))
        }
        Syn::Spread(_) => err("PATTY003", "패턴 자리의 스프레드는 정적으로 풀 수 없습니다.", loc),
        Syn::Unsupported { what, .. } => err("PATTY005", format!("지원하지 않는 패턴 구문입니다: {what}"), loc),
        Syn::P => Ok(PVal::Ns),
        Syn::Hole { id, facts } => Ok(pat(dynamic_value(Ref { id: *id, facts: facts.clone() }, loc, rt)?, Chain::None)),
        Syn::Member { obj, prop, .. } => match eval(obj, loc, fb, rt)? {
            PVal::Ns => match prop.as_str() {
                "_" | "any" | "unknown" => Ok(pat(Pat::Any, Chain::Basic)),
                "string" => Ok(pat(Pat::Typeof("string"), Chain::Str)),
                "number" => Ok(pat(Pat::Typeof("number"), Chain::Num)),
                "bigint" => Ok(pat(Pat::Typeof("bigint"), Chain::Big)),
                "boolean" => Ok(pat(Pat::Typeof("boolean"), Chain::Basic)),
                "symbol" => Ok(pat(Pat::Typeof("symbol"), Chain::Basic)),
                "nullish" => Ok(pat(Pat::Nullish, Chain::Basic)),
                "nonNullable" => Ok(pat(Pat::NonNullable, Chain::Basic)),
                "union" | "intersection" | "not" | "when" | "select" | "optional" | "instanceOf" | "shape" | "array" | "set" | "map" | "record" => {
                    Ok(PVal::Fn { name: prop.clone(), recv: None })
                }
                _ => err("PATTY005", format!("알 수 없는 `P.{prop}` 입니다."), loc),
            },
            PVal::Pat(p, c) => Ok(PVal::Fn { name: prop.clone(), recv: Some((p, c)) }),
            PVal::Fn { name, .. } => err("PATTY005", format!("`{name}.{prop}` 은 지원하지 않습니다."), loc),
        },
        Syn::Call { callee, args, .. } => match eval(callee, loc, fb, rt)? {
            PVal::Fn { name, recv: Some(recv) } => call_method(recv, &name, args, loc, fb, rt),
            PVal::Fn { name, recv: None } => call_p(&name, args, loc, fb, rt),
            _ => err("PATTY005", "패턴 자리에서 P 가 아닌 함수를 호출했습니다.", loc),
        },
    }
}

fn obj_key(k: &ObjKey, loc: &Option<Loc>) -> R<PKey> {
    match k {
        ObjKey::Name(n) => Ok(PKey::Name(n.clone())),
        ObjKey::Hole { id, facts } => {
            if facts.value_kind != Some(ValueKind::Symbol) {
                return err("PATTY002", "계산된 키는 문자열 리터럴이나 심볼이어야 합니다.", &facts.loc.clone().or(loc.clone()));
            }
            Ok(PKey::Sym(Ref { id: *id, facts: facts.clone() }))
        }
    }
}

fn is_index(k: &str) -> bool {
    let ok = !k.is_empty() && k.bytes().all(|b| b.is_ascii_digit()) && (k == "0" || !k.starts_with('0'));
    ok && k.parse::<f64>().map(|n| n < 4294967295.0).unwrap_or(false)
}

/// Reflect.ownKeys 순서: 정수 키(오름차순) → 그 밖의 문자열 키(처음 나온 순서) → 심볼 키. 같은 키는 뒤 값이 앞 자리를 씀.
fn own_keys_order(props: Vec<(PKey, Pat)>) -> Vec<(PKey, Pat)> {
    let mut names: Vec<(String, Pat)> = Vec::new();
    let mut syms = Vec::new();
    for (k, p) in props {
        match k {
            PKey::Name(n) => match names.iter_mut().find(|(m, _)| *m == n) {
                Some(slot) => slot.1 = p,
                None => names.push((n, p)),
            },
            PKey::Sym(r) => syms.push((PKey::Sym(r), p)),
        }
    }
    let mut index: Vec<(String, Pat)> = names.iter().filter(|(k, _)| is_index(k)).cloned().collect();
    index.sort_by(|a, b| a.0.parse::<f64>().unwrap().partial_cmp(&b.0.parse::<f64>().unwrap()).unwrap());
    let named = names.into_iter().filter(|(k, _)| !is_index(k));
    index.into_iter().chain(named).map(|(k, p)| (PKey::Name(k), p)).chain(syms).collect()
}

fn dynamic_value(r: Ref, loc: &Option<Loc>, rt: bool) -> R<Pat> {
    if r.facts.func.is_some() {
        return Ok(Pat::Value(r, Eq::Strict));
    }
    match r.facts.value_kind {
        Some(ValueKind::String | ValueKind::Boolean | ValueKind::BigInt | ValueKind::Symbol | ValueKind::Nullish) => Ok(Pat::Value(r, Eq::Strict)),
        Some(ValueKind::Number | ValueKind::Primitive) => Ok(Pat::Value(r, Eq::ObjectIs)),
        // 함수 값은 [P.matcher] 를 가진 클래스일 수 있어(타입으로 못 가린 경우) 원시값 판정 경로로 둡니다.
        None | Some(ValueKind::Function) if rt => Ok(Pat::MaybePrim(r)),
        _ if rt => Ok(Pat::Runtime(r)),
        _ => err("PATTY002", "빌드 때 모양을 알 수 없는 패턴입니다.", &r.facts.loc.clone().or(loc.clone())),
    }
}

fn ref_arg(s: Option<&Syn>, what: &str, loc: &Option<Loc>) -> R<Ref> {
    match s {
        Some(Syn::Hole { id, facts }) => Ok(Ref { id: *id, facts: facts.clone() }),
        _ => err("PATTY005", format!("{what} 인자는 식이어야 합니다."), loc),
    }
}

fn check_arg(s: &Syn, loc: &Option<Loc>) -> R<Arg> {
    match s {
        Syn::Lit(v) => Ok(Arg::Lit(v.clone())),
        Syn::Hole { id, facts } => Ok(Arg::Ref(Ref { id: *id, facts: facts.clone() })),
        _ => err("PATTY005", "가드 사슬 인자는 리터럴이나 식이어야 합니다.", loc),
    }
}

fn pats(args: &[Syn], loc: &Option<Loc>, fb: &mut dyn FnMut(HoleId), rt: bool) -> R<Vec<Pat>> {
    let mut out = Vec::new();
    for a in args {
        out.push(normalize(a, loc, fb, rt)?);
    }
    Ok(out)
}

fn one(mut ps: Vec<Pat>, what: &str, loc: &Option<Loc>) -> R<Box<Pat>> {
    if ps.is_empty() {
        return err("PATTY005", format!("{what} 에 패턴 인자가 없습니다."), loc);
    }
    Ok(Box::new(ps.remove(0)))
}

fn call_p(name: &str, args: &[Syn], loc: &Option<Loc>, fb: &mut dyn FnMut(HoleId), rt: bool) -> R<PVal> {
    Ok(match name {
        "union" => pat(Pat::Or(pats(args, loc, fb, rt)?), Chain::Basic),
        "intersection" => pat(Pat::And(pats(args, loc, fb, rt)?), Chain::Basic),
        "not" => pat(Pat::Not(one(pats(args, loc, fb, rt)?, "P.not", loc)?), Chain::Basic),
        "optional" => pat(Pat::Optional(one(pats(args, loc, fb, rt)?, "P.optional", loc)?), Chain::Basic),
        "shape" => pat(Pat::Shape(one(pats(args, loc, fb, rt)?, "P.shape", loc)?), Chain::Basic),
        "when" => pat(Pat::Guard(ref_arg(args.first(), "P.when", loc)?), Chain::None),
        "instanceOf" => pat(Pat::InstanceOf(ref_arg(args.first(), "P.instanceOf", loc)?), Chain::Basic),
        "select" => pat(select_from(args, loc, fb, rt)?, Chain::Basic),
        "array" => pat(Pat::Array(if args.is_empty() { None } else { Some(Box::new(normalize(&args[0], loc, fb, rt)?)) }), Chain::Array),
        "set" => pat(Pat::Set(if args.is_empty() { None } else { Some(Box::new(normalize(&args[0], loc, fb, rt)?)) }), Chain::Basic),
        "map" => {
            if args.len() == 1 {
                return err("PATTY005", "`P.map` 은 인자가 없거나 (키, 값) 둘이어야 합니다.", loc);
            }
            let kv = if args.is_empty() { None } else { Some((Box::new(normalize(&args[0], loc, fb, rt)?), Box::new(normalize(&args[1], loc, fb, rt)?))) };
            pat(Pat::Map(kv), Chain::Basic)
        }
        "record" => {
            if args.is_empty() {
                return err("PATTY005", "`P.record` 에는 (값) 이나 (키, 값) 패턴이 필요합니다.", loc);
            }
            let k = if args.len() == 1 { Pat::Typeof("string") } else { normalize(&args[0], loc, fb, rt)? };
            let v = normalize(&args[if args.len() == 1 { 0 } else { 1 }], loc, fb, rt)?;
            pat(Pat::Record(Box::new(k), Box::new(v)), Chain::Basic)
        }
        _ => return err("PATTY005", format!("알 수 없는 `P.{name}()` 입니다."), loc),
    })
}

/// ts-pattern 의 select(...args): 첫 인자가 문자열이면 키, 인자가 둘이면 두 번째가 패턴입니다.
fn select_from(args: &[Syn], loc: &Option<Loc>, fb: &mut dyn FnMut(HoleId), rt: bool) -> R<Pat> {
    let Some(first) = args.first() else { return Ok(Pat::Select(ANON.into(), None)) };
    if let Syn::Hole { facts, .. } = first {
        if !matches!(facts.value_kind, Some(k) if k != ValueKind::String && k != ValueKind::Unknown && k != ValueKind::Primitive) {
            return err("PATTY002", "P.select 의 키는 문자열 리터럴이어야 합니다.", loc);
        }
    }
    let key = match first {
        Syn::Lit(LitV::Str(s)) => Some(s.clone()),
        _ => None,
    };
    let sub = if args.len() == 2 { Some(&args[1]) } else if key.is_some() { None } else { Some(first) };
    let key = key.unwrap_or_else(|| ANON.into());
    match sub {
        None | Some(Syn::Lit(LitV::Undefined)) => Ok(Pat::Select(key, None)),
        Some(s) => {
            let p = normalize(s, loc, fb, rt)?;
            // 런타임 값이면 undefined 일 수 있으므로 그때는 하위 패턴이 없는 것으로 봅니다.
            if let Syn::Hole { id, facts } = s {
                return Ok(Pat::Select(key, Some(Box::new(Pat::IfDefined(Ref { id: *id, facts: facts.clone() }, Box::new(p))))));
            }
            Ok(Pat::Select(key, Some(Box::new(p))))
        }
    }
}

fn call_method(recv: (Pat, Chain), name: &str, args: &[Syn], loc: &Option<Loc>, fb: &mut dyn FnMut(HoleId), rt: bool) -> R<PVal> {
    let (p, chain) = recv;
    if chain == Chain::None || (chain == Chain::Array && name != "optional" && name != "select") {
        return err("PATTY005", format!("이 패턴에는 `.{name}()` 이 없습니다."), loc);
    }
    let keep = if chain == Chain::Array { Chain::Array } else { Chain::Basic };
    match name {
        "optional" => return Ok(pat(Pat::Optional(Box::new(p)), keep)),
        "and" | "or" => {
            let other = normalize(args.first().unwrap_or(&Syn::Lit(LitV::Undefined)), loc, fb, rt)?;
            let ps = vec![p, other];
            return Ok(pat(if name == "and" { Pat::And(ps) } else { Pat::Or(ps) }, Chain::Basic));
        }
        "select" => {
            let key = match args.first() {
                None => ANON.to_string(),
                Some(Syn::Lit(LitV::Str(s))) => s.clone(),
                _ => return err("PATTY002", "`.select()` 의 키는 문자열 리터럴이어야 합니다.", loc),
            };
            return Ok(pat(Pat::Select(key, Some(Box::new(p))), keep));
        }
        _ => {}
    }
    let table: &[(&'static str, usize)] = match chain {
        Chain::Str => &[("startsWith", 1), ("endsWith", 1), ("includes", 1), ("minLength", 1), ("length", 1), ("maxLength", 1), ("regex", 1)],
        Chain::Num => &[("between", 2), ("lt", 1), ("gt", 1), ("lte", 1), ("gte", 1), ("int", 0), ("finite", 0), ("positive", 0), ("negative", 0)],
        Chain::Big => &[("between", 2), ("lt", 1), ("gt", 1), ("lte", 1), ("gte", 1), ("positive", 0), ("negative", 0)],
        _ => &[],
    };
    let Some(&(kind, arity)) = table.iter().find(|(k, _)| *k == name) else {
        return err("PATTY005", format!("이 패턴에는 `.{name}()` 이 없습니다."), loc);
    };
    let mut cargs = Vec::new();
    for a in args.iter().take(arity) {
        cargs.push(check_arg(a, loc)?);
    }
    Ok(pat(Pat::And(vec![p, Pat::Check(kind, cargs)]), chain))
}

/// getSelectionKeys 순서의 선택 키 조각입니다. 런타임 패턴 자리에는 Ref 가 들어갑니다.
#[derive(Clone, Debug)]
pub enum KeyPart {
    Key(String),
    Runtime(Ref),
}

pub fn selection_key_parts(p: &Pat, out: &mut Vec<KeyPart>) {
    match p {
        Pat::Obj(props) => props.iter().for_each(|(_, q)| selection_key_parts(q, out)),
        Pat::Tuple(items) => items.iter().for_each(|q| selection_key_parts(q, out)),
        Pat::VTuple { start, rest, end } => {
            start.iter().for_each(|q| selection_key_parts(q, out));
            selection_key_parts(rest, out);
            end.iter().for_each(|q| selection_key_parts(q, out));
        }
        Pat::And(ps) | Pat::Or(ps) => ps.iter().for_each(|q| selection_key_parts(q, out)),
        Pat::Optional(q) => selection_key_parts(q, out),
        Pat::Array(Some(q)) | Pat::Set(Some(q)) => selection_key_parts(q, out),
        Pat::Map(Some((k, v))) | Pat::Record(k, v) => {
            selection_key_parts(k, out);
            selection_key_parts(v, out);
        }
        Pat::Select(k, q) => {
            out.push(KeyPart::Key(k.clone()));
            if let Some(q) = q {
                selection_key_parts(q, out);
            }
        }
        Pat::Runtime(r) | Pat::MaybePrim(r) => out.push(KeyPart::Runtime(r.clone())),
        Pat::IfDefined(_, q) => selection_key_parts(q, out),
        _ => {}
    }
}

pub fn key_parts(p: &Pat) -> Vec<KeyPart> {
    let mut v = Vec::new();
    selection_key_parts(p, &mut v);
    v
}

pub fn has_runtime_keys(p: &Pat) -> bool {
    key_parts(p).iter().any(|k| matches!(k, KeyPart::Runtime(_)))
}

fn push_unique(out: &mut Vec<String>, k: &str) {
    if !out.iter().any(|x| x == k) {
        out.push(k.to_string());
    }
}

/// 선택 키(getSelectionKeys 순서, 첫 등장). 런타임 조각의 키는 빠집니다.
pub fn selection_keys(p: &Pat) -> Vec<String> {
    let mut out = Vec::new();
    for k in key_parts(p) {
        if let KeyPart::Key(k) = k {
            push_unique(&mut out, &k);
        }
    }
    out
}

/// 맞을 때 실제로 쓰는 순서(가변 튜플만 다름: 앞 → 뒤 → 가운데).
pub fn write_keys(p: &Pat) -> Vec<String> {
    let mut out = Vec::new();
    wk(p, &mut out);
    out
}

fn wk(p: &Pat, out: &mut Vec<String>) {
    match p {
        Pat::Obj(props) => props.iter().for_each(|(_, q)| wk(q, out)),
        Pat::Tuple(items) => items.iter().for_each(|q| wk(q, out)),
        Pat::VTuple { start, rest, end } => {
            start.iter().for_each(|q| wk(q, out));
            end.iter().for_each(|q| wk(q, out));
            wk(rest, out);
        }
        Pat::And(ps) => ps.iter().for_each(|q| wk(q, out)),
        Pat::Or(_) => selection_keys(p).iter().for_each(|k| push_unique(out, k)),
        Pat::Optional(q) | Pat::IfDefined(_, q) => wk(q, out),
        Pat::Array(Some(q)) | Pat::Set(Some(q)) => wk(q, out),
        Pat::Map(Some((k, v))) | Pat::Record(k, v) => {
            wk(k, out);
            wk(v, out);
        }
        Pat::Select(k, q) => {
            push_unique(out, k);
            if let Some(q) = q {
                wk(q, out);
            }
        }
        _ => {}
    }
}

/// 맞았을 때 선택 키가 있을지·어떤 순서일지가 실행에 따라 달라지는지입니다.
pub fn dynamic_keys(p: &Pat) -> bool {
    match p {
        Pat::Runtime(_) | Pat::MaybePrim(_) => true,
        Pat::IfDefined(_, q) => !key_parts(q).is_empty(),
        Pat::Set(Some(q)) => !key_parts(q).is_empty(),
        Pat::Map(Some(_)) | Pat::Record(..) => !key_parts(p).is_empty(),
        Pat::Obj(props) => props.iter().any(|(_, q)| dynamic_keys(q)),
        Pat::Tuple(items) => items.iter().any(dynamic_keys),
        Pat::VTuple { start, rest, end } => {
            start.iter().chain(std::iter::once(rest.as_ref())).chain(end.iter()).any(dynamic_keys)
                || (!key_parts(rest).is_empty() && end.iter().any(|e| !key_parts(e).is_empty()))
        }
        Pat::And(ps) | Pat::Or(ps) => ps.iter().any(dynamic_keys),
        Pat::Optional(q) => dynamic_keys(q),
        Pat::Select(_, Some(q)) | Pat::Array(Some(q)) => dynamic_keys(q),
        _ => false,
    }
}

/// 패턴이 undefined 를 반드시 거부하는지입니다(참이면 객체 키의 in 검사를 뺄 수 있음, 가정 A2).
pub fn rejects_undefined(p: &Pat) -> bool {
    match p {
        Pat::Lit(v) => *v != LitV::Undefined,
        Pat::Typeof(_) | Pat::NonNullable | Pat::Obj(_) | Pat::Tuple(_) | Pat::VTuple { .. } | Pat::Array(_) | Pat::Check(..) | Pat::Set(_) | Pat::Map(_) | Pat::Record(..) => true,
        Pat::And(ps) => ps.iter().any(rejects_undefined),
        Pat::Or(ps) => ps.iter().all(rejects_undefined),
        Pat::Select(_, Some(q)) => rejects_undefined(q),
        Pat::Shape(q) => rejects_undefined(q),
        Pat::Value(r, _) => matches!(r.facts.value_kind, Some(k) if !matches!(k, ValueKind::Nullish | ValueKind::Primitive | ValueKind::Unknown)),
        _ => false,
    }
}
