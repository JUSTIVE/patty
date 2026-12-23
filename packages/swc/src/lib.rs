//! patty SWC 플러그인 — ts-pattern 의 match·isMatching 을 빌드 때 일반 분기 코드로 바꿉니다.
//!
//! 하는 일은 Babel·oxc 프런트엔드와 같습니다(사슬 인식 → MatchSite → 코어 → 출력). SWC 고유의 점:
//! - 식별자는 이름 + 문맥(ctxt)으로 구별되고 출력 끝에 hygiene 이 이름 충돌을 풉니다. 그래서 생성한 임시 변수는
//!   따로 만든 ctxt, 생성 코드의 전역 참조(Object 등)는 unresolved ctxt, 원본 조각은 원래 ctxt 를 지켜
//!   서로 가리거나 붙잡지 않습니다. 핸들러 매개변수도 자리 표시로 넘겨 원래 ctxt 를 지킵니다.
//! - Wasm 안에는 TypeScript 타입 검사기가 없습니다. 같은 파일의 리터럴 const·enum 만 값 종류를 알고,
//!   나머지 동적 값은 실행 때 원시값인지 보고(Object.is) 아니면 @justive/patty-runtime 으로 맞춥니다.

pub mod core;

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use swc_core::common::comments::Comments;
use swc_core::common::errors::HANDLER;
use swc_core::common::{BytePos, Mark, SourceMapper, Span, Spanned, SyntaxContext, DUMMY_SP};
use swc_core::ecma::ast::*;
use swc_core::ecma::atoms::Atom;
use swc_core::ecma::parser::{EsSyntax, Parser, StringInput, Syntax};
use swc_core::ecma::visit::{Visit, VisitMut, VisitMutWith, VisitWith};
use swc_core::plugin::{plugin_transform, proxies::TransformPluginProgramMetadata};

use crate::core::codegen::{compile_is_matching, compile_match, Host, Output};
use crate::core::syn::{
    Arm, BodyKind, FnFacts, HoleFacts, HoleId, LitV, Loc, MatchSite, ObjKey, Param, PattyError, Position, Syn, Terminal, ValueKind, Whole,
};

#[plugin_transform]
pub fn process_transform(mut program: Program, metadata: TransformPluginProgramMetadata) -> Program {
    let unresolved = SyntaxContext::empty().apply_mark(metadata.unresolved_mark);
    let comments = metadata.comments.clone();
    let sm = metadata.source_map.clone();
    let mut p = Patty::new(unresolved, Box::new(move |pos| {
        let l = sm.lookup_char_pos(pos);
        Loc { line: l.line, column: l.col.0 + 1 }
    }), Box::new(move |pos| comments.as_ref().map(|c| c.get_leading(pos).unwrap_or_default().iter().map(|c| c.text.to_string()).collect()).unwrap_or_default()));
    program.visit_mut_with(&mut p);
    program
}

type Id = (Atom, SyntaxContext);

fn id_of(i: &Ident) -> Id {
    (i.sym.clone(), i.ctxt)
}

#[derive(Clone)]
enum HoleNode {
    Expr(Box<Expr>),
    Body(Vec<Stmt>),
}

#[derive(Clone)]
enum ParamNode {
    Ident(Ident),
    Pat(Pat),
}

#[derive(Default)]
struct Frame {
    /// 지금 문장 앞에 선언할 식 자리 임시 변수입니다. None 이면 그런 문장이 없어(매개변수 기본값 등) IIFE 를 씁니다.
    temps: Option<Vec<Ident>>,
}

pub struct Patty {
    unresolved: SyntaxContext,
    private: SyntaxContext,
    loc_of: Box<dyn Fn(BytePos) -> Loc>,
    leading: Box<dyn Fn(BytePos) -> Vec<String>>,
    imports: HashMap<Id, &'static str>,
    ns: HashSet<Id>,
    consts: HashMap<Id, Box<Expr>>,
    enums: HashMap<Id, HashMap<String, ValueKind>>,
    top_level: HashSet<Id>,
    counter: usize,
    fresh_names: HashSet<String>,
    hoisted: Vec<ModuleItem>,
    ne: Option<Ident>,
    new_ne: bool,
    runtime_idents: Vec<(String, Ident)>,
    frames: Vec<Frame>,
    stmt_lo: Vec<BytePos>,
    chain_depth: usize,
    // 한 사슬을 컴파일하는 동안의 구멍들
    holes: HashMap<HoleId, HoleNode>,
    params: HashMap<String, ParamNode>,
    next_hole: usize,
}

impl Patty {
    fn new(unresolved: SyntaxContext, loc_of: Box<dyn Fn(BytePos) -> Loc>, leading: Box<dyn Fn(BytePos) -> Vec<String>>) -> Patty {
        Patty {
            unresolved,
            private: SyntaxContext::empty().apply_mark(Mark::new()),
            loc_of,
            leading,
            imports: HashMap::new(),
            ns: HashSet::new(),
            consts: HashMap::new(),
            enums: HashMap::new(),
            top_level: HashSet::new(),
            counter: 0,
            fresh_names: HashSet::new(),
            hoisted: vec![],
            ne: None,
            new_ne: false,
            runtime_idents: vec![],
            frames: vec![Frame { temps: None }],
            stmt_lo: vec![],
            chain_depth: 0,
            holes: HashMap::new(),
            params: HashMap::new(),
            next_hole: 0,
        }
    }

    fn ident(&self, name: &str, ctxt: SyntaxContext) -> Ident {
        Ident::new(name.into(), DUMMY_SP, ctxt)
    }

    fn loc(&self, span: Span) -> Option<Loc> {
        if span.lo.is_dummy() { None } else { Some((self.loc_of)(span.lo)) }
    }

    fn report(&self, span: Span, e: &PattyError) {
        HANDLER.with(|h| h.struct_span_err(span, &format!("[patty] {} {}", e.code, e.message)).emit());
    }

    // ── 사전 조사 ─────────────────────────────────────────────────

    fn scan(&mut self, m: &Module) {
        for item in &m.body {
            match item {
                ModuleItem::ModuleDecl(ModuleDecl::Import(d)) => {
                    for s in &d.specifiers {
                        match s {
                            ImportSpecifier::Named(n) => {
                                self.top_level.insert(id_of(&n.local));
                                if &*d.src.value.to_string_lossy() != "ts-pattern" || d.type_only || n.is_type_only {
                                    continue;
                                }
                                let exported = match &n.imported {
                                    Some(ModuleExportName::Ident(i)) => i.sym.to_string(),
                                    Some(ModuleExportName::Str(s)) => s.value.to_string_lossy().to_string(),
                                    None => n.local.sym.to_string(),
                                };
                                let name: &'static str = match exported.as_str() {
                                    "match" => "match",
                                    "P" | "Pattern" => "P",
                                    "isMatching" => "isMatching",
                                    "NonExhaustiveError" => {
                                        self.ne = Some(n.local.clone());
                                        "NonExhaustiveError"
                                    }
                                    _ => continue,
                                };
                                self.imports.insert(id_of(&n.local), name);
                            }
                            ImportSpecifier::Namespace(ns) => {
                                self.top_level.insert(id_of(&ns.local));
                                if &*d.src.value.to_string_lossy() == "ts-pattern" && !d.type_only {
                                    self.ns.insert(id_of(&ns.local));
                                }
                            }
                            ImportSpecifier::Default(df) => {
                                self.top_level.insert(id_of(&df.local));
                            }
                        }
                    }
                }
                ModuleItem::Stmt(Stmt::Decl(d)) | ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(ExportDecl { decl: d, .. })) => self.top_decl(d),
                _ => {}
            }
        }
        let mut c = Collect { consts: HashMap::new(), enums: HashMap::new() };
        m.visit_with(&mut c);
        self.consts = c.consts;
        self.enums = c.enums;
    }

    fn top_decl(&mut self, d: &Decl) {
        match d {
            Decl::Var(v) => {
                for dc in &v.decls {
                    let mut ids = Vec::new();
                    pat_ids(&dc.name, &mut ids);
                    self.top_level.extend(ids);
                }
            }
            Decl::Fn(f) => {
                self.top_level.insert(id_of(&f.ident));
            }
            Decl::Class(c) => {
                self.top_level.insert(id_of(&c.ident));
            }
            Decl::TsEnum(e) => {
                self.top_level.insert(id_of(&e.id));
            }
            _ => {}
        }
    }

    fn imported(&self, e: &Expr, name: &str) -> bool {
        match unwrap(e) {
            Expr::Ident(i) => self.imports.get(&id_of(i)) == Some(&name),
            Expr::Member(m) => match (&*m.obj, &m.prop) {
                (Expr::Ident(o), MemberProp::Ident(p)) => {
                    let prop = if &*p.sym == "Pattern" { "P" } else { &*p.sym };
                    prop == name && self.ns.contains(&id_of(o))
                }
                _ => false,
            },
            _ => false,
        }
    }

    fn p_rooted(&self, e: &Expr) -> bool {
        let mut cur = e;
        loop {
            if self.imported(cur, "P") {
                return true;
            }
            match cur {
                Expr::Member(m) => cur = &m.obj,
                Expr::Call(c) => match &c.callee {
                    Callee::Expr(x) => cur = x,
                    _ => return false,
                },
                Expr::Paren(p) => cur = &p.expr,
                _ => return false,
            }
        }
    }

    // ── 사슬 ─────────────────────────────────────────────────────

    /// e 가 match(…) 로 시작하는 사슬이면 (match 호출, 단계들) 을 돌려줍니다. 단계는 (메서드, 인자) 입니다.
    fn chain<'e>(&self, e: &'e CallExpr) -> Option<(&'e CallExpr, Vec<(String, &'e [ExprOrSpread])>)> {
        let mut steps = Vec::new();
        let mut cur = e;
        loop {
            let Callee::Expr(callee) = &cur.callee else { return None };
            if self.imported(callee, "match") {
                steps.reverse();
                return Some((cur, steps));
            }
            let Expr::Member(m) = &**callee else { return None };
            let MemberProp::Ident(p) = &m.prop else { return None };
            let Expr::Call(inner) = &*m.obj else { return None };
            steps.push((p.sym.to_string(), &cur.args[..]));
            cur = inner;
        }
    }

    fn ignored_at(&self, lo: BytePos) -> bool {
        (self.leading)(lo).iter().any(|t| t.split_whitespace().any(|w| w == "patty-ignore"))
    }

    fn is_ignored(&self, e: &CallExpr) -> bool {
        self.ignored_at(e.span.lo) || (self.chain_depth == 0 && self.stmt_lo.last().map(|lo| self.ignored_at(*lo)).unwrap_or(false))
    }

    /// 사슬의 인자(입력·패턴·핸들러)를 먼저 방문해 안쪽 match 를 먼저 바꿉니다.
    fn visit_chain_args(&mut self, e: &mut CallExpr) {
        self.chain_depth += 1;
        let mut cur = e;
        loop {
            for a in cur.args.iter_mut() {
                a.expr.visit_mut_with(self);
            }
            let Callee::Expr(callee) = &mut cur.callee else { break };
            match &mut **callee {
                Expr::Member(m) => match &mut *m.obj {
                    Expr::Call(inner) => cur = inner,
                    _ => break,
                },
                _ => break,
            }
        }
        self.chain_depth -= 1;
    }

    fn reset_site(&mut self) {
        self.holes.clear();
        self.params.clear();
    }

    /// 사슬을 MatchSite 로 읽습니다.
    fn read_site(&mut self, top: &CallExpr, position: Position) -> Result<MatchSite, PattyError> {
        let (root, steps) = self.chain(top).unwrap();
        let loc = self.loc(top.span);
        if root.args.len() != 1 || root.args[0].spread.is_some() {
            return Err(PattyError::new("PATTY005", "match() 는 인자를 하나 받습니다.", loc));
        }
        let input = self.input_syn(&root.args[0].expr);
        let mut arms = Vec::new();
        let mut terminal = Terminal::None;
        for (i, (method, args)) in steps.iter().enumerate() {
            if args.iter().any(|a| a.spread.is_some()) {
                return Err(PattyError::new("PATTY003", format!(".{method}() 에 스프레드 인자를 쓸 수 없습니다."), loc));
            }
            let a: Vec<&Expr> = args.iter().map(|x| &*x.expr).collect();
            match method.as_str() {
                "returnType" | "narrow" => {}
                "with" => {
                    if a.len() < 2 {
                        return Err(PattyError::new("PATTY005", ".with() 에는 패턴과 핸들러가 필요합니다.", loc));
                    }
                    let handler = self.hole(a[a.len() - 1]);
                    if a.len() == 3 {
                        match self.middle_kind(a[1]) {
                            Middle::Guard => {
                                arms.push(Arm::With { patterns: vec![self.pattern_syn(a[0], None)], guard: Some(self.hole(a[1])), ambiguous: None, handler });
                                continue;
                            }
                            Middle::Unknown => {
                                arms.push(Arm::With { patterns: vec![self.pattern_syn(a[0], None)], guard: None, ambiguous: Some(self.hole(a[1])), handler });
                                continue;
                            }
                            Middle::Pattern => {}
                        }
                    }
                    let patterns = a[..a.len() - 1].iter().map(|p| self.pattern_syn(p, None)).collect();
                    arms.push(Arm::With { patterns, guard: None, ambiguous: None, handler });
                }
                "when" => arms.push(Arm::When { pred: self.hole(a[0]), handler: self.hole(a[1]) }),
                "otherwise" => terminal = Terminal::Otherwise(self.hole(a[0])),
                "exhaustive" => terminal = Terminal::Exhaustive(a.first().map(|h| self.hole(h))),
                "run" => terminal = Terminal::Run,
                _ => return Err(PattyError::new("PATTY005", format!("지원하지 않는 메서드 .{method}() 입니다."), loc)),
            }
            if matches!(method.as_str(), "otherwise" | "exhaustive" | "run") && i != steps.len() - 1 {
                return Err(PattyError::new("PATTY001", "종결 메서드 뒤에 사슬이 이어집니다.", loc));
            }
        }
        Ok(MatchSite { input, arms, terminal, position, loc })
    }

    fn middle_kind(&self, e: &Expr) -> Middle {
        let n = unwrap(e);
        if let Expr::Ident(i) = n {
            if i.ctxt == self.unresolved && matches!(&*i.sym, "undefined" | "NaN" | "Infinity") {
                return Middle::Pattern;
            }
        }
        if matches!(n, Expr::Arrow(_) | Expr::Fn(_)) {
            return Middle::Guard;
        }
        if matches!(n, Expr::Object(_) | Expr::Array(_) | Expr::Lit(_) | Expr::Tpl(_)) || self.p_rooted(n) || literal_syn(n, self.unresolved).is_some() {
            return Middle::Pattern;
        }
        match self.value_kind(n) {
            Some(ValueKind::Function) => Middle::Guard,
            Some(_) => Middle::Pattern,
            None => Middle::Unknown,
        }
    }

    fn input_syn(&mut self, e: &Expr) -> Syn {
        if let Expr::Array(a) = unwrap(e) {
            if a.elems.iter().all(|x| matches!(x, Some(ExprOrSpread { spread: None, .. }))) {
                let items = a.elems.iter().map(|x| {
                    let x = &x.as_ref().unwrap().expr;
                    literal_syn(x, self.unresolved).unwrap_or_else(|| self.hole(x))
                }).collect();
                return Syn::Arr { items, whole: None };
            }
        }
        self.hole(e)
    }

    /// 패턴 자리의 식입니다. inl: 같은 모듈의 const 패턴을 펼치는 중이면 Some(이미 펼친 바인딩).
    fn pattern_syn(&mut self, e: &Expr, inl: Option<&HashSet<Id>>) -> Syn {
        let n = unwrap(e);
        if let Some(l) = literal_syn(n, self.unresolved) {
            return l;
        }
        match n {
            Expr::Object(o) => {
                let whole = self.whole(n, inl);
                let mut props = Vec::new();
                for p in &o.props {
                    match p {
                        PropOrSpread::Spread(s) => match self.const_pattern(&s.expr, inl) {
                            Some(Syn::Obj { props: more, .. }) => props.extend(more),
                            _ => return Syn::Unsupported { what: "객체 패턴의 스프레드".into(), whole },
                        },
                        PropOrSpread::Prop(p) => match &**p {
                            Prop::KeyValue(kv) => {
                                let key = match &kv.key {
                                    PropName::Ident(i) => ObjKey::Name(i.sym.to_string()),
                                    PropName::Str(s) => ObjKey::Name(s.value.to_string_lossy().to_string()),
                                    PropName::Num(x) => ObjKey::Name(ryu_js::Buffer::new().format(x.value).to_string()),
                                    PropName::Computed(c) => match literal_syn(unwrap(&c.expr), self.unresolved) {
                                        Some(Syn::Lit(LitV::Str(s))) => ObjKey::Name(s),
                                        _ => match self.maybe_inline_hole(&c.expr, inl) {
                                            Syn::Hole { id, facts } => ObjKey::Hole { id, facts },
                                            _ => return Syn::Unsupported { what: "객체 패턴의 계산된 키".into(), whole },
                                        },
                                    },
                                    PropName::BigInt(_) => return Syn::Unsupported { what: "객체 패턴의 BigInt 키".into(), whole },
                                };
                                props.push((key, self.pattern_syn(&kv.value, inl)));
                            }
                            Prop::Shorthand(i) => props.push((ObjKey::Name(i.sym.to_string()), self.pattern_syn(&Expr::Ident(i.clone()), inl))),
                            _ => return Syn::Unsupported { what: "객체 패턴의 메서드".into(), whole },
                        },
                    }
                }
                Syn::Obj { props, whole }
            }
            Expr::Array(a) => {
                let whole = self.whole(n, inl);
                let mut items = Vec::new();
                for x in &a.elems {
                    match x {
                        None => return Syn::Unsupported { what: "배열 패턴의 빈 자리".into(), whole },
                        Some(ExprOrSpread { spread: Some(_), expr }) => items.push(Syn::Spread(Box::new(self.pattern_syn(expr, inl)))),
                        Some(ExprOrSpread { expr, .. }) => items.push(self.pattern_syn(expr, inl)),
                    }
                }
                Syn::Arr { items, whole }
            }
            _ if self.p_rooted(n) => self.p_syn(n, inl),
            Expr::Ident(i) => {
                let id = id_of(i);
                if !inl.map(|s| s.contains(&id)).unwrap_or(false) {
                    if let Some(init) = self.consts.get(&id).cloned() {
                        let mut seen = inl.cloned().unwrap_or_default();
                        seen.insert(id);
                        let syn = self.pattern_syn(&init, Some(&seen));
                        if !blocks_inline(&syn) {
                            return syn;
                        }
                    }
                }
                self.maybe_inline_hole(e, inl)
            }
            _ => self.maybe_inline_hole(e, inl),
        }
    }

    fn maybe_inline_hole(&mut self, e: &Expr, inl: Option<&HashSet<Id>>) -> Syn {
        if inl.is_some() && !self.safe_to_move(e) {
            return Syn::Unsupported { what: "옮기면 뜻이 달라지는 조각".into(), whole: None };
        }
        self.hole(e)
    }

    /// const 패턴 안 조각을 쓰는 자리로 옮겨도 되는지입니다. hygiene 이 바인딩을 지키므로, 남는 위험은
    /// 정의 때와 쓸 때 값이 다른 경우(다시 대입되는 변수)와 화살표의 this 뿐입니다.
    fn safe_to_move(&self, e: &Expr) -> bool {
        let n = unwrap(e);
        if let Expr::Arrow(a) = n {
            let mut t = UsesThis(false);
            a.body.visit_with(&mut t);
            return !t.0;
        }
        if matches!(n, Expr::Fn(_)) {
            return true;
        }
        if !is_pure(n) {
            return false;
        }
        let mut ids = IdentRefs(Vec::new());
        n.visit_with(&mut ids);
        ids.0.iter().all(|id| id.1 == self.unresolved || self.consts.contains_key(id) || self.imports.contains_key(id) || self.ns.contains(id))
    }

    fn const_pattern(&mut self, e: &Expr, inl: Option<&HashSet<Id>>) -> Option<Syn> {
        let Expr::Ident(i) = unwrap(e) else { return None };
        let id = id_of(i);
        if inl.map(|s| s.contains(&id)).unwrap_or(false) {
            return None;
        }
        let init = self.consts.get(&id)?.clone();
        if !matches!(unwrap(&init), Expr::Object(_) | Expr::Array(_)) {
            return None;
        }
        let mut seen = inl.cloned().unwrap_or_default();
        seen.insert(id);
        let syn = self.pattern_syn(&init, Some(&seen));
        if blocks_inline(&syn) { None } else { Some(syn) }
    }

    fn whole(&mut self, e: &Expr, inl: Option<&HashSet<Id>>) -> Option<Whole> {
        match self.maybe_inline_hole(e, inl) {
            Syn::Hole { id, facts } => Some(Whole { id, facts }),
            _ => None,
        }
    }

    fn p_syn(&mut self, e: &Expr, inl: Option<&HashSet<Id>>) -> Syn {
        let n = unwrap(e);
        if self.imported(n, "P") {
            return Syn::P;
        }
        match n {
            Expr::Member(m) => {
                let prop = match &m.prop {
                    MemberProp::Ident(i) => i.sym.to_string(),
                    MemberProp::Computed(c) => match unwrap(&c.expr) {
                        Expr::Lit(Lit::Str(s)) => s.value.to_string_lossy().to_string(),
                        _ => return Syn::Unsupported { what: "P 의 계산된 멤버".into(), whole: None },
                    },
                    _ => return Syn::Unsupported { what: "P 의 멤버".into(), whole: None },
                };
                Syn::Member { obj: Box::new(self.p_syn(&m.obj, inl)), prop, whole: None }
            }
            Expr::Call(c) => {
                let whole = self.whole(n, inl);
                let Callee::Expr(callee) = &c.callee else { return Syn::Unsupported { what: "P 식".into(), whole } };
                let mut args = Vec::new();
                for a in &c.args {
                    if a.spread.is_none() {
                        args.push(self.pattern_syn(&a.expr, inl));
                        continue;
                    }
                    match self.const_pattern(&a.expr, inl) {
                        Some(Syn::Arr { items, .. }) if !items.iter().any(|i| matches!(i, Syn::Spread(_))) => args.extend(items),
                        _ => return Syn::Unsupported { what: "인자 스프레드".into(), whole },
                    }
                }
                Syn::Call { callee: Box::new(self.p_syn(callee, inl)), args, whole }
            }
            _ => Syn::Unsupported { what: "P 식".into(), whole: None },
        }
    }

    /// 원본 조각을 구멍으로 등록합니다(복사본). 가려지지 않은 전역 undefined·NaN·Infinity 는 리터럴입니다.
    fn hole(&mut self, e: &Expr) -> Syn {
        let n = unwrap(e);
        if let Expr::Ident(i) = n {
            if i.ctxt == self.unresolved {
                match &*i.sym {
                    "undefined" => return Syn::Lit(LitV::Undefined),
                    "NaN" => return Syn::Lit(LitV::Num(f64::NAN)),
                    "Infinity" => return Syn::Lit(LitV::Num(f64::INFINITY)),
                    _ => {}
                }
            }
        }
        let id = self.next_hole;
        self.next_hole += 1;
        self.holes.insert(id, HoleNode::Expr(Box::new(e.clone())));
        let func = match n {
            Expr::Arrow(a) => Some(Rc::new(self.arrow_facts(id, a))),
            Expr::Fn(f) => Some(Rc::new(self.fn_facts(id, &f.function))),
            _ => None,
        };
        let mut ay = AwaitYield(false);
        if func.is_none() {
            n.visit_with(&mut ay);
        }
        let facts = HoleFacts { pure: is_pure(n), func, value_kind: self.value_kind(n), has_await_or_yield: ay.0, loc: self.loc(e.span()) };
        Syn::Hole { id, facts: Rc::new(facts) }
    }

    fn arrow_facts(&mut self, id: HoleId, a: &ArrowExpr) -> FnFacts {
        let params = a.params.iter().map(|p| self.param(id, p)).collect();
        let body_hole = self.next_hole;
        self.next_hole += 1;
        let (body_kind, has_var) = match &*a.body {
            ArrowFunctionBody::FunctionBody(b) => {
                self.holes.insert(body_hole, HoleNode::Body(b.stmts.clone()));
                (BodyKind::Block, has_var_or_directive(&b.stmts))
            }
            ArrowFunctionBody::Expr(e) => {
                self.holes.insert(body_hole, HoleNode::Expr(e.clone()));
                (BodyKind::Expr, false)
            }
        };
        let mut t = UsesThis(false);
        a.body.visit_with(&mut t);
        FnFacts { arrow: true, is_async: a.is_async, generator: a.is_generator, params, body_kind, body_hole, has_var, closed: !t.0 && self.closed(a) }
    }

    fn fn_facts(&mut self, id: HoleId, f: &Function) -> FnFacts {
        let params = f.params.iter().map(|p| self.param(id, &p.pat)).collect();
        let body_hole = self.next_hole;
        self.next_hole += 1;
        let b = f.body.clone().map(|b| b.stmts).unwrap_or_default();
        let has_var = has_var_or_directive(&b);
        self.holes.insert(body_hole, HoleNode::Body(b));
        FnFacts { arrow: false, is_async: f.is_async, generator: f.is_generator, params, body_kind: BodyKind::Block, body_hole, has_var, closed: self.closed(f) }
    }

    /// 매개변수를 자리 표시 이름으로 넘깁니다(채울 때 원래 식별자·패턴으로 되돌려 ctxt 를 지킴).
    fn param(&mut self, _fn_hole: HoleId, p: &Pat) -> Param {
        let ph = |this: &mut Self, node: ParamNode| {
            let name = format!("__patty_param_{}__", this.next_hole);
            this.next_hole += 1;
            this.params.insert(name.clone(), node);
            name
        };
        match p {
            Pat::Ident(b) if !b.id.optional => {
                let mut id = b.id.clone();
                id.optional = false;
                let name = ph(self, ParamNode::Ident(id));
                Param::Id { name: name.clone(), text: name }
            }
            Pat::Object(o) => {
                let mut stripped = o.clone();
                stripped.type_ann = None;
                let simple: Option<Vec<(String, String)>> = o.props.iter().map(|q| match q {
                    ObjectPatProp::KeyValue(kv) => match (&kv.key, &*kv.value) {
                        (PropName::Ident(k), Pat::Ident(v)) => Some((k.sym.to_string(), v.id.clone())),
                        (PropName::Str(k), Pat::Ident(v)) => Some((k.value.to_string_lossy().to_string(), v.id.clone())),
                        _ => None,
                    },
                    ObjectPatProp::Assign(a) if a.value.is_none() => Some((a.key.sym.to_string(), a.key.id.clone())),
                    _ => None,
                }).map(|x| x.map(|(k, i)| (k, i))).collect::<Option<Vec<(String, Ident)>>>().map(|xs| {
                    xs.into_iter().map(|(k, i)| (k, ph(self, ParamNode::Ident(i)))).collect()
                });
                let text = ph(self, ParamNode::Pat(Pat::Object(stripped)));
                Param::Obj { props: simple, text }
            }
            Pat::Array(a) => {
                let mut stripped = a.clone();
                stripped.type_ann = None;
                let simple: Option<Vec<Option<String>>> = a.elems.iter().map(|e| match e {
                    None => Some(None),
                    Some(Pat::Ident(b)) => Some(Some(b.id.clone())),
                    _ => None,
                }).collect::<Option<Vec<Option<Ident>>>>().map(|xs| {
                    xs.into_iter().map(|x| x.map(|i| ph(self, ParamNode::Ident(i)))).collect()
                });
                let text = ph(self, ParamNode::Pat(Pat::Array(stripped)));
                Param::Arr { elems: simple, text }
            }
            _ => Param::Complex,
        }
    }

    /// 함수 밖 지역 바인딩을 쓰지 않으면(모듈 최상위·전역만) 최상위로 옮길 수 있습니다.
    fn closed<N: VisitWith<IdentRefs> + VisitWith<Declared>>(&self, f: &N) -> bool {
        let mut refs = IdentRefs(Vec::new());
        f.visit_with(&mut refs);
        let mut decl = Declared(HashSet::new());
        f.visit_with(&mut decl);
        refs.0.iter().all(|id| decl.0.contains(id) || id.1 == self.unresolved && &*id.0 != "arguments" || self.top_level.contains(id))
    }

    /// 같은 파일에서 아는 값 종류입니다(리터럴 const, enum 멤버, as const 객체의 리터럴 속성).
    fn value_kind(&self, e: &Expr) -> Option<ValueKind> {
        match unwrap(e) {
            Expr::Ident(i) => self.consts.get(&id_of(i)).and_then(|init| lit_kind(unwrap(init))),
            Expr::Member(m) => {
                let (Expr::Ident(o), MemberProp::Ident(p)) = (unwrap(&m.obj), &m.prop) else { return None };
                if let Some(members) = self.enums.get(&id_of(o)) {
                    return members.get(&*p.sym).copied();
                }
                let init = self.consts.get(&id_of(o))?;
                let Expr::Object(obj) = unwrap(init) else { return None };
                obj.props.iter().find_map(|q| match q {
                    PropOrSpread::Prop(q) => match &**q {
                        Prop::KeyValue(kv) if matches!(&kv.key, PropName::Ident(k) if k.sym == p.sym) => lit_kind(unwrap(&kv.value)),
                        _ => None,
                    },
                    _ => None,
                })
            }
            n => lit_kind(n),
        }
    }

    // ── 출력 ─────────────────────────────────────────────────────

    fn compile(&mut self, top: &CallExpr, position: Position) -> Option<Output> {
        self.reset_site();
        let site = match self.read_site(top, position) {
            Ok(s) => s,
            Err(e) => {
                self.report(top.span, &e);
                return None;
            }
        };
        match compile_match(&site, self) {
            Ok(o) => Some(o),
            Err(e) => {
                self.report(top.span, &e);
                None
            }
        }
    }

    fn parse_stmts(&self, code: &str) -> Vec<Stmt> {
        let src = format!("function __patty__() {{\n{code}\n}}");
        let mut p = Parser::new(Syntax::Es(EsSyntax::default()), StringInput::new(&src, BytePos(1), BytePos(1 + src.len() as u32)), None);
        let script = p.parse_script().unwrap_or_else(|e| panic!("patty: 생성 코드를 읽지 못했습니다: {:?}\n{code}", e.kind()));
        let Some(Stmt::Decl(Decl::Fn(f))) = script.body.into_iter().next() else { unreachable!() };
        f.function.body.unwrap().stmts
    }

    fn parse_expr(&self, code: &str) -> Box<Expr> {
        let mut stmts = self.parse_stmts(&format!("({code});"));
        let Stmt::Expr(e) = stmts.remove(0) else { unreachable!() };
        e.expr
    }

    fn parse_items(&self, code: &str) -> Vec<ModuleItem> {
        let mut p = Parser::new(Syntax::Es(EsSyntax::default()), StringInput::new(code, BytePos(1), BytePos(1 + code.len() as u32)), None);
        let m = p.parse_module().unwrap_or_else(|e| panic!("patty: 생성 코드를 읽지 못했습니다: {:?}\n{code}", e.kind()));
        m.body
    }

    fn fill<N: VisitMutWith<Filler>>(&mut self, node: &mut N) {
        let mut f = Filler {
            holes: std::mem::take(&mut self.holes),
            params: std::mem::take(&mut self.params),
            private: self.private,
            unresolved: self.unresolved,
            fresh: self.fresh_names.clone(),
            ne: self.ne.clone(),
            used: HashSet::new(),
        };
        node.visit_mut_with(&mut f);
        self.holes = f.holes;
        self.params = f.params;
    }

    fn take_hoisted(&mut self, out: &Output) {
        if out.hoisted.is_empty() {
            return;
        }
        let mut items = self.parse_items(&out.hoisted.join("\n"));
        for it in items.iter_mut() {
            self.fill(it);
        }
        self.hoisted.extend(items);
    }

    /// 문장 자리(return·식 문장)의 사슬을 바꿉니다.
    fn stmt_chain(&mut self, call: &mut CallExpr, position: Position) -> Option<Vec<Stmt>> {
        self.visit_chain_args(call);
        if self.is_ignored(call) {
            return None;
        }
        let out = self.compile(call, position)?;
        let mut stmts = self.parse_stmts(&out.code);
        for s in stmts.iter_mut() {
            self.fill(s);
        }
        self.take_hoisted(&out);
        Some(stmts)
    }

    fn handle_list_item(&mut self, stmt: &mut Stmt) -> Option<Vec<Stmt>> {
        // const x = match(...) (선언 하나)
        let Stmt::Decl(Decl::Var(v)) = stmt else { return None };
        if v.decls.len() != 1 {
            return None;
        }
        let init = v.decls[0].init.as_mut()?;
        let Expr::Call(call) = &mut **init else { return None };
        self.chain(call)?;
        self.visit_chain_args(call);
        if self.is_ignored(call) {
            return None;
        }
        let out = self.compile(call, Position::Assign)?;
        let mut stmts = self.parse_stmts(&out.code);
        for s in stmts.iter_mut() {
            self.fill(s);
        }
        self.take_hoisted(&out);
        *init = Box::new(Expr::Ident(self.ident(out.result_var.as_ref().unwrap(), self.private)));
        Some(stmts)
    }

    fn visit_list<T: ListItem>(&mut self, items: &mut Vec<T>) {
        let mut out = Vec::with_capacity(items.len());
        for mut item in items.drain(..) {
            let lo = item.lo();
            self.stmt_lo.push(lo);
            let saved = self.frames.last_mut().unwrap().temps.replace(Vec::new());
            let mut before = Vec::new();
            if let Some(stmt) = item.as_stmt_mut() {
                if let Some(pre) = self.handle_list_item(stmt) {
                    before = pre;
                }
            }
            item.visit_mut_with(self);
            let temps = std::mem::replace(&mut self.frames.last_mut().unwrap().temps, saved).unwrap_or_default();
            self.stmt_lo.pop();
            if !temps.is_empty() {
                out.push(T::from_stmt(self.let_decl(&temps)));
            }
            out.extend(before.into_iter().map(T::from_stmt));
            out.push(item);
        }
        *items = out;
    }

    fn let_decl(&self, names: &[Ident]) -> Stmt {
        Stmt::Decl(Decl::Var(Box::new(VarDecl {
            span: DUMMY_SP,
            ctxt: SyntaxContext::empty(),
            kind: VarDeclKind::Let,
            declare: false,
            decls: names.iter().map(|n| VarDeclarator { span: DUMMY_SP, name: Pat::Ident(BindingIdent { id: n.clone(), type_ann: None }), init: None, definite: false }).collect(),
        })))
    }

    /// 식 자리 임시 변수 이름 → 식별자. 매개변수 자리 표시면 원래 식별자입니다.
    fn temp_ident(&self, n: &str) -> Ident {
        match self.params.get(n) {
            Some(ParamNode::Ident(i)) => i.clone(),
            _ => self.ident(n, self.private),
        }
    }
}

#[derive(PartialEq, Eq)]
enum Middle {
    Guard,
    Pattern,
    Unknown,
}

impl Host for Patty {
    fn fresh(&mut self, hint: &str) -> String {
        self.counter += 1;
        let name = format!("_{}{}", hint.trim_start_matches('_').replace(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '$', "_"), self.counter);
        self.fresh_names.insert(name.clone());
        name
    }
    fn non_exhaustive_error(&mut self) -> String {
        if let Some(i) = &self.ne {
            return if self.new_ne { i.sym.to_string() } else { "__patty_ne__".into() };
        }
        let name = self.fresh("NonExhaustiveError");
        self.ne = Some(self.ident(&name, self.private));
        self.new_ne = true;
        name
    }
    fn expr_temps(&self) -> bool {
        self.frames.last().map(|f| f.temps.is_some()).unwrap_or(false)
    }
    /// 코어가 넘기는 이름은 이미 매개변수 자리 표시입니다. 식별자 매개변수면 그대로 써도 원래 ctxt 로 채워집니다.
    fn rename_param(&mut self, _fn_hole: HoleId, name: &str) -> Option<String> {
        matches!(self.params.get(name), Some(ParamNode::Ident(_))).then(|| name.to_string())
    }
    fn has_runtime(&self) -> bool {
        true
    }
    fn runtime(&mut self, name: &str) -> Option<String> {
        if let Some((_, i)) = self.runtime_idents.iter().find(|(n, _)| n == name) {
            return Some(i.sym.to_string());
        }
        let local = self.fresh(name);
        let ident = self.ident(&local, self.private);
        self.runtime_idents.push((name.to_string(), ident));
        Some(local)
    }
}

trait ListItem: VisitMutWith<Patty> {
    fn lo(&self) -> BytePos;
    fn as_stmt_mut(&mut self) -> Option<&mut Stmt>;
    fn from_stmt(s: Stmt) -> Self;
}

impl ListItem for Stmt {
    fn lo(&self) -> BytePos {
        self.span().lo
    }
    fn as_stmt_mut(&mut self) -> Option<&mut Stmt> {
        Some(self)
    }
    fn from_stmt(s: Stmt) -> Self {
        s
    }
}

impl ListItem for ModuleItem {
    fn lo(&self) -> BytePos {
        self.span().lo
    }
    fn as_stmt_mut(&mut self) -> Option<&mut Stmt> {
        match self {
            ModuleItem::Stmt(s) => Some(s),
            _ => None,
        }
    }
    fn from_stmt(s: Stmt) -> Self {
        ModuleItem::Stmt(s)
    }
}

impl VisitMut for Patty {
    fn visit_mut_module(&mut self, m: &mut Module) {
        self.scan(m);
        if self.imports.is_empty() && self.ns.is_empty() {
            return;
        }
        // export const x = match(...) 는 앞에 문장을 넣어야 하므로 먼저 export 를 풀어 다룹니다.
        let mut items = Vec::with_capacity(m.body.len());
        for item in m.body.drain(..) {
            match item {
                ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(ExportDecl { span, decl: Decl::Var(v) })) => {
                    let mut s = Stmt::Decl(Decl::Var(v));
                    self.stmt_lo.push(span.lo);
                    let pre = self.handle_list_item(&mut s);
                    self.stmt_lo.pop();
                    if let Some(pre) = pre {
                        items.extend(pre.into_iter().map(ModuleItem::Stmt));
                    }
                    let Stmt::Decl(Decl::Var(v)) = s else { unreachable!() };
                    items.push(ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(ExportDecl { span, decl: Decl::Var(v) })));
                }
                other => items.push(other),
            }
        }
        m.body = items;
        self.visit_mut_module_items(&mut m.body);
        self.finish_module(m);
    }

    fn visit_mut_module_items(&mut self, items: &mut Vec<ModuleItem>) {
        self.visit_list(items);
    }

    fn visit_mut_stmts(&mut self, stmts: &mut Vec<Stmt>) {
        self.visit_list(stmts);
    }

    fn visit_mut_stmt(&mut self, s: &mut Stmt) {
        let replaced = match s {
            Stmt::Return(ReturnStmt { arg: Some(arg), .. }) => match &mut **arg {
                Expr::Call(call) if self.chain(call).is_some() => self.stmt_chain(call, Position::Return),
                _ => None,
            },
            Stmt::Expr(ExprStmt { expr, .. }) => match &mut **expr {
                Expr::Call(call) if self.chain(call).is_some() => self.stmt_chain(call, Position::Statement),
                _ => None,
            },
            _ => None,
        };
        match replaced {
            Some(stmts) => *s = Stmt::Block(BlockStmt { span: DUMMY_SP, ctxt: SyntaxContext::empty(), stmts }),
            None => s.visit_mut_children_with(self),
        }
    }

    fn visit_mut_function(&mut self, f: &mut Function) {
        // 매개변수 기본값에는 임시 변수를 둘 문장이 없습니다(IIFE).
        self.frames.push(Frame { temps: None });
        f.params.visit_mut_with(self);
        f.decorators.visit_mut_with(self);
        f.body.visit_mut_with(self);
        self.frames.pop();
    }

    fn visit_mut_class_member(&mut self, m: &mut ClassMember) {
        self.frames.push(Frame { temps: None });
        m.visit_mut_children_with(self);
        self.frames.pop();
    }

    fn visit_mut_arrow_expr(&mut self, a: &mut ArrowExpr) {
        self.frames.push(Frame { temps: None });
        a.params.visit_mut_with(self);
        match &mut *a.body {
            ArrowFunctionBody::FunctionBody(b) => b.visit_mut_with(self),
            ArrowFunctionBody::Expr(e) => {
                if let Expr::Call(call) = &mut **e {
                    if self.chain(call).is_some() {
                        if let Some(stmts) = self.stmt_chain(call, Position::Return) {
                            a.body = Box::new(ArrowFunctionBody::FunctionBody(FunctionBody { span: DUMMY_SP, stmts }));
                            self.frames.pop();
                            return;
                        }
                    }
                }
                // 식 본문: 임시 변수가 생기면 블록으로 바꿔 선언합니다.
                self.frames.last_mut().unwrap().temps = Some(Vec::new());
                e.visit_mut_with(self);
                let temps = self.frames.last_mut().unwrap().temps.take().unwrap_or_default();
                if !temps.is_empty() {
                    let body = std::mem::replace(e, Box::new(Expr::Invalid(Invalid { span: DUMMY_SP })));
                    let stmts = vec![self.let_decl(&temps), Stmt::Return(ReturnStmt { span: DUMMY_SP, arg: Some(body) })];
                    a.body = Box::new(ArrowFunctionBody::FunctionBody(FunctionBody { span: DUMMY_SP, stmts }));
                }
            }
        }
        self.frames.pop();
    }

    fn visit_mut_expr(&mut self, e: &mut Expr) {
        let Expr::Call(call) = e else {
            return e.visit_mut_children_with(self);
        };
        if let Callee::Expr(callee) = &call.callee {
            if self.imported(callee, "isMatching") {
                call.args.visit_mut_with(self);
                if self.is_ignored(call) {
                    return;
                }
                if let Some(x) = self.is_matching(call) {
                    *e = *x;
                }
                return;
            }
        }
        if self.chain(call).is_none() {
            return e.visit_mut_children_with(self);
        }
        self.visit_chain_args(call);
        if self.is_ignored(call) {
            return;
        }
        let Some(out) = self.compile(call, Position::Expression) else { return };
        let mut x = self.parse_expr(&out.code);
        if !out.temps.is_empty() {
            // 자리 표시 지도는 다음 사슬에서 비워지므로 지금 식별자로 바꿔 둡니다.
            let temps: Vec<Ident> = out.temps.iter().map(|n| self.temp_ident(n)).collect();
            if let Some(t) = &mut self.frames.last_mut().unwrap().temps {
                t.extend(temps);
            }
        }
        self.fill(&mut x);
        self.take_hoisted(&out);
        *e = *x;
    }
}

impl Patty {
    fn is_matching(&mut self, call: &CallExpr) -> Option<Box<Expr>> {
        self.reset_site();
        let loc = self.loc(call.span);
        if call.args.iter().any(|a| a.spread.is_some()) || !(1..=2).contains(&call.args.len()) {
            self.report(call.span, &PattyError::new("PATTY005", "isMatching() 은 인자를 하나나 둘 받습니다(스프레드 없이).", loc));
            return None;
        }
        let pattern = self.pattern_syn(&call.args[0].expr, None);
        let value = call.args.get(1).map(|a| self.hole(&a.expr));
        match compile_is_matching(&pattern, value.as_ref(), self, loc) {
            Ok(out) => {
                let mut x = self.parse_expr(&out.code);
                self.fill(&mut x);
                self.take_hoisted(&out);
                Some(x)
            }
            Err(err) => {
                self.report(call.span, &err);
                None
            }
        }
    }

    /// import 정리와 더하기, 모듈 최상위 선언 넣기.
    fn finish_module(&mut self, m: &mut Module) {
        let mut used = Used(HashMap::new());
        m.visit_with(&mut used);
        for item in m.body.iter_mut() {
            let ModuleItem::ModuleDecl(ModuleDecl::Import(d)) = item else { continue };
            if &*d.src.value.to_string_lossy() != "ts-pattern" || d.type_only {
                continue;
            }
            d.specifiers.retain(|s| match s {
                ImportSpecifier::Named(n) => {
                    let id = id_of(&n.local);
                    !(matches!(self.imports.get(&id), Some(&"match" | &"P" | &"isMatching")) && used.0.get(&id).copied().unwrap_or(0) == 0)
                }
                ImportSpecifier::Namespace(ns) => used.0.get(&id_of(&ns.local)).copied().unwrap_or(0) > 0,
                ImportSpecifier::Default(_) => true,
            });
        }
        let mut extra = Vec::new();
        if self.new_ne {
            let local = self.ne.clone().unwrap();
            extra.push(import_decl("ts-pattern", vec![("NonExhaustiveError".into(), local)]));
        }
        if !self.runtime_idents.is_empty() {
            extra.push(import_decl("@justive/patty-runtime", self.runtime_idents.clone()));
        }
        // 지정자가 모두 빠진 ts-pattern import 는 지웁니다(부수 효과 없음).
        m.body.retain(|item| !matches!(item, ModuleItem::ModuleDecl(ModuleDecl::Import(d)) if &*d.src.value.to_string_lossy() == "ts-pattern" && d.specifiers.is_empty() && !d.type_only));
        let at = m.body.iter().position(|i| !matches!(i, ModuleItem::ModuleDecl(ModuleDecl::Import(_)))).unwrap_or(m.body.len());
        let hoisted = std::mem::take(&mut self.hoisted);
        let tail = m.body.split_off(at);
        m.body.extend(extra);
        m.body.extend(hoisted);
        m.body.extend(tail);
    }
}

fn import_decl(src: &str, specs: Vec<(String, Ident)>) -> ModuleItem {
    ModuleItem::ModuleDecl(ModuleDecl::Import(ImportDecl {
        span: DUMMY_SP,
        specifiers: specs.into_iter().map(|(imported, local)| ImportSpecifier::Named(ImportNamedSpecifier {
            span: DUMMY_SP,
            local,
            imported: Some(ModuleExportName::Ident(Ident::new(imported.into(), DUMMY_SP, SyntaxContext::empty()))),
            is_type_only: false,
        })).collect(),
        src: Box::new(Str::from(src)),
        type_only: false,
        with: None,
        phase: Default::default(),
    }))
}

// ── 채우기 ─────────────────────────────────────────────────────

/// 생성 코드의 자리 표시를 원본으로 바꾸고, 생성 식별자에 ctxt 를 줍니다.
pub struct Filler {
    holes: HashMap<HoleId, HoleNode>,
    params: HashMap<String, ParamNode>,
    private: SyntaxContext,
    unresolved: SyntaxContext,
    fresh: HashSet<String>,
    ne: Option<Ident>,
    used: HashSet<HoleId>,
}

impl Filler {
    fn hole_id(sym: &str, prefix: &str) -> Option<HoleId> {
        sym.strip_prefix(prefix)?.strip_suffix("__")?.parse().ok()
    }

    fn take(&mut self, id: HoleId) -> Option<HoleNode> {
        self.used.insert(id);
        self.holes.get(&id).cloned()
    }
}

impl VisitMut for Filler {
    fn visit_mut_expr(&mut self, e: &mut Expr) {
        if let Expr::Ident(i) = e {
            if let Some(id) = Self::hole_id(&i.sym, "__patty_hole_") {
                if let Some(HoleNode::Expr(x)) = self.take(id) {
                    *e = Expr::Paren(ParenExpr { span: DUMMY_SP, expr: x });
                    return;
                }
            }
        }
        e.visit_mut_children_with(self);
    }

    fn visit_mut_stmts(&mut self, stmts: &mut Vec<Stmt>) {
        let mut out = Vec::with_capacity(stmts.len());
        for mut s in stmts.drain(..) {
            if let Stmt::Expr(ExprStmt { expr, .. }) = &s {
                if let Expr::Ident(i) = &**expr {
                    if let Some(id) = Self::hole_id(&i.sym, "__patty_body_") {
                        match self.take(id) {
                            Some(HoleNode::Body(b)) => out.extend(b),
                            Some(HoleNode::Expr(x)) => out.push(Stmt::Expr(ExprStmt { span: DUMMY_SP, expr: x })),
                            None => {}
                        }
                        continue;
                    }
                }
            }
            s.visit_mut_with(self);
            out.push(s);
        }
        *stmts = out;
    }

    fn visit_mut_pat(&mut self, p: &mut Pat) {
        if let Pat::Ident(b) = p {
            if let Some(ParamNode::Pat(x)) = self.params.get(&*b.id.sym).cloned() {
                *p = x;
                return;
            }
        }
        p.visit_mut_children_with(self);
    }

    fn visit_mut_ident(&mut self, i: &mut Ident) {
        let sym = &*i.sym;
        if let Some(ParamNode::Ident(orig)) = self.params.get(sym) {
            *i = orig.clone();
        } else if sym == "__patty_ne__" {
            if let Some(ne) = &self.ne {
                *i = ne.clone();
            }
        } else if self.fresh.contains(sym) {
            i.ctxt = self.private;
        } else {
            i.ctxt = self.unresolved;
        }
    }
}

// ── 도움 방문자·함수 ─────────────────────────────────────────────

struct Collect {
    consts: HashMap<Id, Box<Expr>>,
    enums: HashMap<Id, HashMap<String, ValueKind>>,
}

impl Visit for Collect {
    fn visit_var_decl(&mut self, v: &VarDecl) {
        if v.kind == VarDeclKind::Const {
            for d in &v.decls {
                if let (Pat::Ident(b), Some(init)) = (&d.name, &d.init) {
                    self.consts.insert(id_of(&b.id), init.clone());
                }
            }
        }
        v.visit_children_with(self);
    }
    fn visit_ts_enum_decl(&mut self, e: &TsEnumDecl) {
        let mut members = HashMap::new();
        for m in &e.members {
            let name = match &m.id {
                TsEnumMemberId::Ident(i) => i.sym.to_string(),
                TsEnumMemberId::Str(s) => s.value.to_string_lossy().to_string(),
                #[allow(unreachable_patterns)]
                _ => continue,
            };
            let kind = match m.init.as_deref().map(unwrap) {
                None => Some(ValueKind::Number),
                Some(Expr::Lit(Lit::Str(_))) | Some(Expr::Tpl(_)) => Some(ValueKind::String),
                Some(Expr::Lit(Lit::Num(_))) | Some(Expr::Unary(_)) => Some(ValueKind::Number),
                _ => None,
            };
            if let Some(k) = kind {
                members.insert(name, k);
            }
        }
        self.enums.insert(id_of(&e.id), members);
    }
}

struct IdentRefs(Vec<Id>);
impl Visit for IdentRefs {
    fn visit_ident(&mut self, i: &Ident) {
        self.0.push(id_of(i));
    }
}

struct Declared(HashSet<Id>);
impl Visit for Declared {
    fn visit_binding_ident(&mut self, b: &BindingIdent) {
        self.0.insert(id_of(&b.id));
    }
    fn visit_fn_decl(&mut self, f: &FnDecl) {
        self.0.insert(id_of(&f.ident));
        f.visit_children_with(self);
    }
    fn visit_class_decl(&mut self, c: &ClassDecl) {
        self.0.insert(id_of(&c.ident));
        c.visit_children_with(self);
    }
    fn visit_fn_expr(&mut self, f: &FnExpr) {
        if let Some(i) = &f.ident {
            self.0.insert(id_of(i));
        }
        f.visit_children_with(self);
    }
    fn visit_assign_pat_prop(&mut self, a: &AssignPatProp) {
        self.0.insert(id_of(&a.key.id));
        a.visit_children_with(self);
    }
}

struct UsesThis(bool);
impl Visit for UsesThis {
    fn visit_this_expr(&mut self, _: &ThisExpr) {
        self.0 = true;
    }
    fn visit_super(&mut self, _: &Super) {
        self.0 = true;
    }
    fn visit_meta_prop_expr(&mut self, _: &MetaPropExpr) {
        self.0 = true;
    }
    fn visit_ident(&mut self, i: &Ident) {
        if &*i.sym == "arguments" {
            self.0 = true;
        }
    }
    fn visit_function(&mut self, _: &Function) {}
}

struct AwaitYield(bool);
impl Visit for AwaitYield {
    fn visit_await_expr(&mut self, _: &AwaitExpr) {
        self.0 = true;
    }
    fn visit_yield_expr(&mut self, _: &YieldExpr) {
        self.0 = true;
    }
    fn visit_function(&mut self, _: &Function) {}
    fn visit_arrow_expr(&mut self, _: &ArrowExpr) {}
}

struct VarFinder(bool);
impl Visit for VarFinder {
    fn visit_var_decl(&mut self, v: &VarDecl) {
        if v.kind == VarDeclKind::Var {
            self.0 = true;
        }
        v.visit_children_with(self);
    }
    fn visit_function(&mut self, _: &Function) {}
    fn visit_arrow_expr(&mut self, _: &ArrowExpr) {}
}

fn has_var_or_directive(stmts: &[Stmt]) -> bool {
    let directive = matches!(stmts.first(), Some(Stmt::Expr(ExprStmt { expr, .. })) if matches!(&**expr, Expr::Lit(Lit::Str(_))));
    let mut v = VarFinder(false);
    stmts.visit_with(&mut v);
    directive || v.0
}

struct Used(HashMap<Id, usize>);
impl Visit for Used {
    fn visit_ident(&mut self, i: &Ident) {
        *self.0.entry(id_of(i)).or_default() += 1;
    }
    fn visit_import_decl(&mut self, _: &ImportDecl) {}
}

fn pat_ids(p: &Pat, out: &mut Vec<Id>) {
    let mut d = Declared(HashSet::new());
    p.visit_with(&mut d);
    out.extend(d.0);
}

fn unwrap(e: &Expr) -> &Expr {
    match e {
        Expr::Paren(p) => unwrap(&p.expr),
        Expr::TsAs(x) => unwrap(&x.expr),
        Expr::TsSatisfies(x) => unwrap(&x.expr),
        Expr::TsNonNull(x) => unwrap(&x.expr),
        Expr::TsTypeAssertion(x) => unwrap(&x.expr),
        Expr::TsConstAssertion(x) => unwrap(&x.expr),
        _ => e,
    }
}

fn literal_syn(e: &Expr, _unresolved: SyntaxContext) -> Option<Syn> {
    match unwrap(e) {
        Expr::Lit(Lit::Str(s)) => Some(Syn::Lit(LitV::Str(s.value.to_string_lossy().to_string()))),
        Expr::Lit(Lit::Num(n)) => Some(Syn::Lit(LitV::Num(n.value))),
        Expr::Lit(Lit::Bool(b)) => Some(Syn::Lit(LitV::Bool(b.value))),
        Expr::Lit(Lit::Null(_)) => Some(Syn::Lit(LitV::Null)),
        Expr::Lit(Lit::BigInt(b)) => Some(Syn::Lit(LitV::BigInt(b.value.to_string()))),
        Expr::Tpl(t) if t.exprs.is_empty() => Some(Syn::Lit(LitV::Str(t.quasis[0].cooked.as_ref().map(|c| c.to_string_lossy().to_string()).unwrap_or_default()))),
        Expr::Unary(u) if u.op == UnaryOp::Minus => match unwrap(&u.arg) {
            Expr::Lit(Lit::Num(n)) => Some(Syn::Lit(LitV::Num(-n.value))),
            Expr::Lit(Lit::BigInt(b)) => Some(Syn::Lit(LitV::BigInt(format!("-{}", b.value)))),
            _ => None,
        },
        _ => None,
    }
}

fn lit_kind(e: &Expr) -> Option<ValueKind> {
    match e {
        Expr::Lit(Lit::Str(_)) => Some(ValueKind::String),
        Expr::Tpl(t) if t.exprs.is_empty() => Some(ValueKind::String),
        Expr::Lit(Lit::Num(_)) => Some(ValueKind::Number),
        Expr::Lit(Lit::Bool(_)) => Some(ValueKind::Boolean),
        Expr::Lit(Lit::Null(_)) => Some(ValueKind::Nullish),
        Expr::Lit(Lit::BigInt(_)) => Some(ValueKind::BigInt),
        Expr::Unary(u) if u.op == UnaryOp::Minus && matches!(unwrap(&u.arg), Expr::Lit(Lit::Num(_))) => Some(ValueKind::Number),
        _ => None,
    }
}

fn is_pure(e: &Expr) -> bool {
    match unwrap(e) {
        Expr::Ident(_) | Expr::This(_) | Expr::Lit(_) | Expr::Arrow(_) | Expr::Fn(_) => true,
        Expr::Tpl(t) => t.exprs.iter().all(|x| is_pure(x)),
        Expr::Member(m) => is_pure(&m.obj) && match &m.prop {
            MemberProp::Computed(c) => matches!(unwrap(&c.expr), Expr::Lit(_)),
            _ => true,
        },
        Expr::Unary(u) => matches!(u.op, UnaryOp::Minus | UnaryOp::Plus | UnaryOp::Bang | UnaryOp::Void | UnaryOp::TypeOf | UnaryOp::Tilde) && is_pure(&u.arg),
        _ => false,
    }
}

fn blocks_inline(s: &Syn) -> bool {
    match s {
        Syn::Unsupported { whole, .. } => whole.is_none(),
        Syn::Obj { props, .. } => props.iter().any(|(_, v)| blocks_inline(v)),
        Syn::Arr { items, .. } => items.iter().any(blocks_inline),
        Syn::Spread(a) => blocks_inline(a),
        Syn::Member { obj, .. } => blocks_inline(obj),
        Syn::Call { callee, args, .. } => blocks_inline(callee) || args.iter().any(blocks_inline),
        _ => false,
    }
}

