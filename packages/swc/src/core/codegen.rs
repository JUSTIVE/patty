//! MatchSite → JS 코드 문자열(packages/core/src/codegen.ts 와 같은 알고리즘).
//! 선택(P.select) 의미·평가 순서·최적화 규칙의 설명은 TypeScript 쪽 주석을 보세요. 여기서는 Rust 로 옮긴 차이만 적습니다:
//! - TS 의 클로저 저장소(Sink)·지연 인자(HArg)·튜플 입력(V.code getter)은 열거형과 Gen 메서드로 옮겼습니다.
//! - 타입 정보가 없는 동적 값(MaybePrim)과 가드인지 모르는 가운데 인자(ambiguous)를 더 다룹니다.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use super::pattern::{dynamic_keys, has_runtime_keys, key_parts, normalize, rejects_undefined, selection_keys, write_keys, Arg, Eq, KeyPart, PKey, Pat, Ref, ANON};
use super::syn::{body_name, hole_name, Arm, BodyKind, FnFacts, HoleId, LitV, Loc, MatchSite, Param, PattyError, Position, Syn, Terminal};

pub trait Host {
    fn fresh(&mut self, hint: &str) -> String;
    fn non_exhaustive_error(&mut self) -> String;
    fn expr_temps(&self) -> bool;
    /// 식 자리 인라인: 매개변수를 새 이름(자리 표시)으로 바꿉니다. None 이면 호출합니다.
    fn rename_param(&mut self, fn_hole: HoleId, name: &str) -> Option<String>;
    fn runtime(&mut self, name: &str) -> Option<String>;
    /// 런타임 도우미를 쓸 수 있는지입니다(runtime() 은 부르면 import 를 더하므로 확인에는 이것을 씁니다).
    fn has_runtime(&self) -> bool;
}

pub struct Output {
    pub code: String,
    pub result_var: Option<String>,
    pub temps: Vec<String>,
    pub hoisted: Vec<String>,
    pub runtime: Vec<Loc>,
}

type R<T> = Result<T, PattyError>;

#[derive(Clone)]
enum VCode {
    Fixed(String),
    /// 튜플 입력 전체(필요할 때 한 번 만듦)
    Whole,
}

#[derive(Clone)]
struct V {
    code: VCode,
    obj: bool,
    tuple: Option<Vec<V>>,
}

impl V {
    fn fixed(s: impl Into<String>) -> V {
        V { code: VCode::Fixed(s.into()), obj: false, tuple: None }
    }
}

#[derive(Clone)]
enum SinkKind {
    Discard,
    Vars(HashMap<String, String>),
    Lazy { vars: HashMap<String, String>, lazy: HashSet<String>, exprs: Rc<RefCell<HashMap<String, String>>> },
    ArmObj { o: String, h: String },
    Obj(String),
    Push(HashMap<String, String>),
    PushOrdered(String),
    /// union 에서 final 저장소를 대안들이 같이 쓰는 비-final 보기
    View(Box<Sink>),
}

#[derive(Clone)]
struct Sink {
    fin: bool,
    kind: SinkKind,
}

impl Sink {
    fn discard() -> Sink {
        Sink { fin: true, kind: SinkKind::Discard }
    }
    fn is_discard(&self) -> bool {
        matches!(self.kind, SinkKind::Discard)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Return,
    Assign,
    Statement,
}

#[derive(Clone)]
enum HCode {
    Whole,
    Fixed(String),
    SelObj { keys: Vec<String>, exprs: Rc<RefCell<HashMap<String, String>>> },
    SelAnon(Rc<RefCell<HashMap<String, String>>>),
    ArmObj { o: String, h: String },
}

#[derive(Clone)]
struct HArg {
    code: HCode,
    vars: Option<Rc<RefCell<HashMap<String, String>>>>,
    tuple: Option<Vec<V>>,
}

fn is_ident(k: &str) -> bool {
    let mut cs = k.chars();
    matches!(cs.next(), Some(c) if c.is_ascii_alphabetic() || c == '_' || c == '$') && cs.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

fn json(s: &str) -> String {
    serde_json::to_string(s).unwrap()
}

fn access(obj: &str, key: &str) -> String {
    if is_ident(key) {
        format!("{obj}.{key}")
    } else {
        format!("{obj}[{}]", json(key))
    }
}

fn balanced(s: &str) -> bool {
    let mut d = 0i32;
    for c in s.chars() {
        if c == '(' {
            d += 1;
        } else if c == ')' {
            d -= 1;
            if d < 0 {
                return false;
            }
        }
    }
    d == 0
}

fn paren(s: &str) -> String {
    let simple = !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$' || c == '.' || c == '!');
    if simple || (s.starts_with('(') && s.ends_with(')') && s.len() >= 2 && balanced(&s[1..s.len() - 1])) {
        s.to_string()
    } else {
        format!("({s})")
    }
}

fn and(parts: &[String]) -> String {
    let xs: Vec<&String> = parts.iter().filter(|p| p.as_str() != "true").collect();
    match xs.len() {
        0 => "true".into(),
        1 => xs[0].clone(),
        _ => xs.iter().map(|p| paren(p)).collect::<Vec<_>>().join(" && "),
    }
}

fn safe(k: &str) -> String {
    k.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '$' { c } else { '_' }).collect()
}

pub fn lit_code(v: &LitV) -> String {
    match v {
        LitV::Undefined => "void 0".into(),
        LitV::Null => "null".into(),
        LitV::Bool(b) => b.to_string(),
        LitV::Str(s) => json(s),
        LitV::BigInt(s) => format!("{s}n"),
        LitV::Num(n) => {
            let n = *n;
            if n.is_nan() {
                "(0 / 0)".into()
            } else if n == f64::INFINITY {
                "(1 / 0)".into()
            } else if n == f64::NEG_INFINITY {
                "(-1 / 0)".into()
            } else if n == 0.0 && n.is_sign_negative() {
                "-0".into()
            } else {
                let s = ryu_js::Buffer::new().format(n).to_string();
                if n < 0.0 { format!("({s})") } else { s }
            }
        }
    }
}

/// ts-pattern 은 리터럴을 Object.is 로 비교합니다. 0·-0·NaN 만 === 와 다릅니다.
fn lit_cond(c: &str, v: &LitV) -> String {
    if let LitV::Num(n) = v {
        if n.is_nan() {
            return format!("{c} !== {c}");
        }
        if *n == 0.0 {
            return format!("Object.is({c}, {})", lit_code(v));
        }
    }
    format!("{c} === {}", lit_code(v))
}

fn syn_ref(s: &Syn) -> R<Ref> {
    match s {
        Syn::Hole { id, facts } => Ok(Ref { id: *id, facts: facts.clone() }),
        _ => Err(PattyError::new("PATTY005", "핸들러·가드는 식이어야 합니다.", None)),
    }
}

pub fn compile_match(site: &MatchSite, host: &mut dyn Host) -> R<Output> {
    Gen::new(site, host).run()
}

pub fn compile_is_matching(pattern: &Syn, value: Option<&Syn>, host: &mut dyn Host, loc: Option<Loc>) -> R<Output> {
    let site = MatchSite { input: value.cloned().unwrap_or(Syn::Lit(LitV::Undefined)), arms: vec![], terminal: Terminal::Run, position: Position::Expression, loc };
    let mut g = Gen::new(&site, host);
    g.is_matching(pattern, value.is_some())
}

struct ArmOut {
    parts: Vec<String>,
    body: String,
    evals: Vec<String>,
}

struct Gen<'a> {
    site: &'a MatchSite,
    host: &'a mut dyn Host,
    lets: Vec<String>,
    hoisted: Vec<String>,
    refs: HashMap<HoleId, String>,
    input: V,
    head: Vec<(String, String)>,
    whole_name: Option<String>,
    whole_at: usize,
    result_var: Option<String>,
    label: Option<String>,
    evals: Vec<Vec<String>>,
    helpers: HashMap<&'static str, String>,
    fallbacks: HashSet<HoleId>,
    normalized: HashMap<*const Syn, Pat>,
    runtime_locs: Vec<Loc>,
}

impl<'a> Gen<'a> {
    fn new(site: &'a MatchSite, host: &'a mut dyn Host) -> Gen<'a> {
        Gen {
            site,
            host,
            lets: vec![],
            hoisted: vec![],
            refs: HashMap::new(),
            input: V::fixed(""),
            head: vec![],
            whole_name: None,
            whole_at: 0,
            result_var: None,
            label: None,
            evals: vec![],
            helpers: HashMap::new(),
            fallbacks: HashSet::new(),
            normalized: HashMap::new(),
            runtime_locs: vec![],
        }
    }

    fn out(&mut self, code: String, temps: Vec<String>) -> Output {
        Output { code, result_var: self.result_var.clone(), temps, hoisted: std::mem::take(&mut self.hoisted), runtime: std::mem::take(&mut self.runtime_locs) }
    }

    fn run(mut self) -> R<Output> {
        let site = self.site;
        if site.position == Position::Expression && !self.host.expr_temps() && has_await_or_yield(site) {
            return Err(PattyError::new("PATTY006", "매개변수 기본값·클래스 필드 안의 match 는 함수로 감싸야 하는데, `await`·`yield` 가 있어 감쌀 수 없습니다. 함수 본문의 `const x = match(...)` 문장으로 꺼내세요.", site.loc.clone()));
        }
        if matches!(site.terminal, Terminal::None) && site.position != Position::Statement {
            return Err(PattyError::new("PATTY001", ".exhaustive()·.otherwise()·.run() 없이 끝난 match 의 값은 ts-pattern 의 사슬 객체라 컴파일할 수 없습니다. 값을 버리는 문장으로 쓰거나 종결 메서드를 붙이세요.", site.loc.clone()));
        }
        if site.position == Position::Expression && self.host.expr_temps() {
            return self.run_expr();
        }
        let mode = match site.position {
            Position::Assign => Mode::Assign,
            Position::Statement => Mode::Statement,
            _ => Mode::Return,
        };
        if mode == Mode::Assign {
            self.result_var = Some(self.host.fresh("result"));
        }
        if mode != Mode::Return {
            self.label = Some(self.host.fresh("match"));
        }
        self.bind_input()?;
        self.prepass()?;
        let mut arms = Vec::new();
        for (i, arm) in site.arms.iter().enumerate() {
            let tail = self.tail(i);
            let (parts, body) = self.arm(arm, mode, &tail)?;
            arms.push(ArmOut { parts, body, evals: self.evals[i].clone() });
        }
        let mut body = self.emit_arms(&arms, 0);
        body.extend(self.evals[site.arms.len()].clone());
        body.push(self.terminal(mode)?);
        let mut decl: Vec<String> = self.head.iter().map(|(n, v)| format!("const {n} = {v};")).collect();
        if !self.lets.is_empty() {
            decl.push(format!("let {};", self.lets.join(", ")));
        }
        let stmts = decl.into_iter().chain(body).collect::<Vec<_>>().join("\n");
        let code = match site.position {
            Position::Return => stmts,
            Position::Expression => format!("(() => {{\n{stmts}\n}})()"),
            Position::Assign => format!("let {};\n{}: {{\n{stmts}\n}}", self.result_var.clone().unwrap(), self.label.clone().unwrap()),
            Position::Statement => format!("{}: {{\n{stmts}\n}}", self.label.clone().unwrap()),
        };
        Ok(self.out(code, vec![]))
    }

    fn is_matching(&mut self, pattern: &Syn, with_value: bool) -> R<Output> {
        let p = self.norm(pattern)?;
        let mut impure: Vec<(String, String)> = Vec::new();
        self.visit_impure(pattern, &mut impure);
        let v = self.host.fresh("value");
        let cond = self.cond(&p, &V::fixed(v.clone()), &Sink::discard())?;
        let ret = if cond == "true" { "true".to_string() } else { format!("!!{}", paren(&cond)) };
        let body = format!("{}return {ret};", if self.lets.is_empty() { String::new() } else { format!("let {};\n", self.lets.join(", ")) });
        let input = if with_value { self.syn_value(&self.site.input)? } else { String::new() };
        if impure.is_empty() && self.hoistable(&p) {
            let name = self.host.fresh("isMatching");
            self.hoisted.push(format!("function {name}({v}) {{\n{body}\n}}"));
            let code = if with_value { format!("{name}({input})") } else { name };
            return Ok(self.out(code, vec![]));
        }
        let f = format!("({v}) => {{\n{body}\n}}");
        let made = if impure.is_empty() {
            format!("({f})")
        } else {
            format!("(({}) => {f})({})", impure.iter().map(|x| x.0.clone()).collect::<Vec<_>>().join(", "), impure.iter().map(|x| x.1.clone()).collect::<Vec<_>>().join(", "))
        };
        let code = if with_value { format!("{made}({input})") } else { made };
        Ok(self.out(code, vec![]))
    }

    fn visit_impure(&mut self, s: &Syn, out: &mut Vec<(String, String)>) {
        if let Some(w) = s.whole() {
            if self.fallbacks.contains(&w.id) {
                return self.visit_impure(&Syn::Hole { id: w.id, facts: w.facts.clone() }, out);
            }
        }
        match s {
            Syn::Hole { id, facts } if !facts.pure && facts.func.is_none() => {
                let name = self.host.fresh("arg");
                out.push((name.clone(), hole_name(*id)));
                self.refs.insert(*id, name);
            }
            Syn::Obj { props, .. } => {
                for (k, v) in props {
                    if let super::syn::ObjKey::Hole { id, facts } = k {
                        self.visit_impure(&Syn::Hole { id: *id, facts: facts.clone() }, out);
                    }
                    self.visit_impure(v, out);
                }
            }
            Syn::Arr { items, .. } => items.iter().for_each(|i| self.visit_impure(i, out)),
            Syn::Spread(a) => self.visit_impure(a, out),
            Syn::Member { obj, .. } => self.visit_impure(obj, out),
            Syn::Call { callee, args, .. } => {
                self.visit_impure(callee, out);
                args.iter().for_each(|a| self.visit_impure(a, out));
            }
            _ => {}
        }
    }

    // ── 식 자리(삼항) ─────────────────────────────────────────────

    fn run_expr(mut self) -> R<Output> {
        let site = self.site;
        self.bind_input()?;
        self.prepass()?;
        let seq = |xs: &Vec<String>| xs.iter().map(|x| x.trim_end_matches(';').to_string()).collect::<Vec<_>>();
        let mut arms = Vec::new();
        for (i, arm) in site.arms.iter().enumerate() {
            let tail = self.tail(i);
            let (parts, args) = self.arm_match(arm)?;
            let body = self.handler_expr(arm_handler(arm), &args, &tail)?;
            arms.push(ArmOut { parts, body, evals: seq(&self.evals[i]) });
        }
        let t_evals = seq(&self.evals[site.arms.len()]);
        let t = self.terminal_expr()?;
        let mut chain = if t_evals.is_empty() { t } else { format!("({})", t_evals.into_iter().chain(std::iter::once(t)).collect::<Vec<_>>().join(", ")) };
        for a in arms.iter().rev() {
            let cond = and(&a.parts);
            let test = if a.evals.is_empty() { paren(&cond) } else { format!("({})", a.evals.iter().cloned().chain(std::iter::once(cond)).collect::<Vec<_>>().join(", ")) };
            chain = format!("{test} ? {} : {chain}", paren(&a.body));
        }
        let temps: Vec<String> = self.head.iter().map(|(n, _)| n.clone()).chain(self.lets.iter().cloned()).collect();
        let assigns: Vec<String> = self.head.iter().map(|(n, v)| format!("{n} = {v}")).collect();
        let code = format!("({})", assigns.into_iter().chain(std::iter::once(chain)).collect::<Vec<_>>().join(", "));
        Ok(self.out(code, temps))
    }

    fn terminal_expr(&mut self) -> R<String> {
        let tuple = self.input.tuple.clone();
        let whole = HArg { code: HCode::Whole, vars: None, tuple: tuple.clone() };
        match &self.site.terminal {
            Terminal::Otherwise(h) | Terminal::Exhaustive(Some(h)) => self.handler_expr(h, &[whole], &[]),
            _ => {
                let value = match &tuple {
                    Some(t) => format!("[{}]", t.iter().map(|e| self.vcode(e)).collect::<Vec<_>>().join(", ")),
                    None => self.input_whole(),
                };
                let ne = self.host.non_exhaustive_error();
                Ok(format!("(() => {{\nthrow new {ne}({value});\n}})()"))
            }
        }
    }

    fn handler_expr(&mut self, h: &Syn, args: &[HArg], tail: &[String]) -> R<String> {
        let mut value = None;
        if let Syn::Hole { id, facts } = h {
            if let Some(f) = &facts.func {
                if f.arrow && !f.is_async && !f.generator && f.body_kind == BodyKind::Expr {
                    if let Some(binds) = self.bind_params_expr(*id, &f.params, args) {
                        value = Some(format!("({})", binds.into_iter().chain(std::iter::once(hole_name(f.body_hole))).collect::<Vec<_>>().join(", ")));
                    }
                }
            }
        }
        let value = match value {
            Some(v) => v,
            None => {
                let r = self.reference(&syn_ref(h)?);
                let a = args.iter().map(|a| self.harg(a)).collect::<Vec<_>>().join(", ");
                format!("{r}({a})")
            }
        };
        if tail.is_empty() {
            return Ok(value);
        }
        let r = self.tmp("ret");
        let mut xs = vec![format!("{r} = {value}")];
        xs.extend(tail.iter().map(|x| x.trim_end_matches(';').to_string()));
        xs.push(r);
        Ok(format!("({})", xs.join(", ")))
    }

    fn bind_params_expr(&mut self, fn_hole: HoleId, params: &[Param], args: &[HArg]) -> Option<Vec<String>> {
        let mut out = Vec::new();
        for (i, p) in params.iter().enumerate() {
            let arg = args.get(i);
            match p {
                Param::Id { name, .. } => {
                    let n = self.host.rename_param(fn_hole, name)?;
                    self.lets.push(n.clone());
                    let v = match arg {
                        Some(a) => self.harg(a),
                        None => "void 0".into(),
                    };
                    out.push(format!("{n} = {v}"));
                }
                Param::Obj { props: Some(props), .. } if arg.and_then(|a| a.vars.as_ref()).map(|vs| props.iter().all(|(k, _)| vs.borrow().contains_key(k))).unwrap_or(false) => {
                    let vars = arg.unwrap().vars.clone().unwrap();
                    for (k, local) in props {
                        let n = self.host.rename_param(fn_hole, local)?;
                        self.lets.push(n.clone());
                        out.push(format!("{n} = {}", vars.borrow().get(k).map(String::as_str).unwrap_or("void 0")));
                    }
                }
                Param::Arr { elems: Some(elems), .. } if arg.and_then(|a| a.tuple.as_ref()).is_some() => {
                    let tuple = arg.unwrap().tuple.clone().unwrap();
                    for (j, e) in elems.iter().enumerate() {
                        if let Some(e) = e {
                            let n = self.host.rename_param(fn_hole, e)?;
                            self.lets.push(n.clone());
                            let v = tuple.get(j).map(|t| self.vcode(t)).unwrap_or_else(|| "void 0".into());
                            out.push(format!("{n} = {v}"));
                        }
                    }
                }
                _ => return None,
            }
        }
        Some(out)
    }

    // ── 입력 ─────────────────────────────────────────────────────

    fn bind_input(&mut self) -> R<()> {
        let input = &self.site.input;
        if let Syn::Arr { items, .. } = input {
            if !items.iter().any(|i| matches!(i, Syn::Spread(_))) {
                let mut elems = Vec::new();
                for item in items {
                    let name = self.host.fresh("in");
                    let v = self.syn_value(item)?;
                    self.head.push((name.clone(), v));
                    elems.push(V::fixed(name));
                }
                self.whole_at = self.head.len();
                self.input = V { code: VCode::Whole, obj: true, tuple: Some(elems) };
                return Ok(());
            }
        }
        let name = self.host.fresh("in");
        let v = self.syn_value(input)?;
        self.head.push((name.clone(), v));
        self.whole_name = Some(name.clone());
        self.input = V::fixed(name);
        Ok(())
    }

    fn input_whole(&mut self) -> String {
        if let Some(n) = &self.whole_name {
            return n.clone();
        }
        let elems = self.input.tuple.clone().unwrap_or_default();
        let name = self.host.fresh("in");
        let arr = format!("[{}]", elems.iter().map(|e| match &e.code { VCode::Fixed(s) => s.clone(), VCode::Whole => unreachable!() }).collect::<Vec<_>>().join(", "));
        self.head.insert(self.whole_at, (name.clone(), arr));
        self.whole_name = Some(name.clone());
        name
    }

    fn vcode(&mut self, v: &V) -> String {
        match &v.code {
            VCode::Fixed(s) => s.clone(),
            VCode::Whole => self.input_whole(),
        }
    }

    fn syn_value(&self, s: &Syn) -> R<String> {
        match s {
            Syn::Hole { id, .. } => Ok(hole_name(*id)),
            Syn::Lit(v) => Ok(lit_code(v)),
            _ => Err(PattyError::new("PATTY005", "match 입력은 식이어야 합니다.", self.site.loc.clone())),
        }
    }

    /// 사슬은 차례로 실행됩니다: 갈래 인자 평가 → 맞으면 핸들러 → 뒤 인자 평가. 부작용 있는 조각은 갈래 자리에서 임시 변수에 담습니다.
    fn prepass(&mut self) -> R<()> {
        let site = self.site;
        for arm in &site.arms {
            if let Arm::With { patterns, .. } = arm {
                for p in patterns {
                    self.norm(p)?;
                }
            }
        }
        for arm in &site.arms {
            let mut cur = Vec::new();
            match arm {
                Arm::With { patterns, guard, ambiguous, handler } => {
                    for p in patterns {
                        self.visit_eval(p, &mut cur);
                    }
                    if let Some(g) = guard {
                        self.visit_eval(g, &mut cur);
                    }
                    if let Some(m) = ambiguous {
                        self.visit_eval(m, &mut cur);
                    }
                    self.visit_eval(handler, &mut cur);
                }
                Arm::When { pred, handler } => {
                    self.visit_eval(pred, &mut cur);
                    self.visit_eval(handler, &mut cur);
                }
            }
            self.evals.push(cur);
        }
        let mut cur = Vec::new();
        if let Terminal::Otherwise(h) | Terminal::Exhaustive(Some(h)) = &site.terminal {
            self.visit_eval(h, &mut cur);
        }
        self.evals.push(cur);
        Ok(())
    }

    fn visit_eval(&mut self, s: &Syn, cur: &mut Vec<String>) {
        if let Some(w) = s.whole() {
            if self.fallbacks.contains(&w.id) {
                return self.visit_eval(&Syn::Hole { id: w.id, facts: w.facts.clone() }, cur);
            }
        }
        match s {
            Syn::Hole { id, facts } => {
                if !facts.pure && facts.func.is_none() {
                    let name = self.tmp("arg");
                    cur.push(format!("{name} = {};", hole_name(*id)));
                    self.refs.insert(*id, name);
                }
            }
            Syn::Obj { props, .. } => {
                for (k, v) in props {
                    if let super::syn::ObjKey::Hole { id, facts } = k {
                        self.visit_eval(&Syn::Hole { id: *id, facts: facts.clone() }, cur);
                    }
                    self.visit_eval(v, cur);
                }
            }
            Syn::Arr { items, .. } => items.iter().for_each(|i| self.visit_eval(i, cur)),
            Syn::Spread(a) => self.visit_eval(a, cur),
            Syn::Member { obj, .. } => self.visit_eval(obj, cur),
            Syn::Call { callee, args, .. } => {
                self.visit_eval(callee, cur);
                args.iter().for_each(|a| self.visit_eval(a, cur));
            }
            _ => {}
        }
    }

    fn tail(&self, i: usize) -> Vec<String> {
        self.evals[i + 1..].iter().flatten().cloned().collect()
    }

    fn norm(&mut self, p: &Syn) -> R<Pat> {
        let key = p as *const Syn;
        if let Some(n) = self.normalized.get(&key) {
            return Ok(n.clone());
        }
        let rt = self.host.has_runtime();
        let mut fb = Vec::new();
        let n = normalize(p, &self.site.loc, &mut |id| fb.push(id), rt)?;
        self.fallbacks.extend(fb);
        self.normalized.insert(key, n.clone());
        Ok(n)
    }

    fn reference(&mut self, r: &Ref) -> String {
        if let Some(k) = self.refs.get(&r.id) {
            return k.clone();
        }
        let mut code = hole_name(r.id);
        if let Some(f) = &r.facts.func {
            if f.closed {
                let name = self.host.fresh("fn");
                self.hoisted.push(format!("const {name} = {code};"));
                code = name;
            } else {
                code = format!("({code})");
            }
        }
        self.refs.insert(r.id, code.clone());
        code
    }

    fn tmp(&mut self, hint: &str) -> String {
        let n = self.host.fresh(hint);
        self.lets.push(n.clone());
        n
    }

    // ── 갈래 ─────────────────────────────────────────────────────

    fn arm(&mut self, arm: &Arm, mode: Mode, tail: &[String]) -> R<(Vec<String>, String)> {
        let (parts, args) = self.arm_match(arm)?;
        let body = self.handler(arm_handler(arm), &args, mode, tail)?;
        Ok((parts, body))
    }

    fn arm_match(&mut self, arm: &Arm) -> R<(Vec<String>, Vec<HArg>)> {
        let whole_arg = HArg { code: HCode::Whole, vars: None, tuple: self.input.tuple.clone() };
        let (patterns, guard, ambiguous) = match arm {
            Arm::When { pred, .. } => {
                let w = self.input_whole();
                let r = self.reference(&syn_ref(pred)?);
                return Ok((vec![format!("{r}({w})")], vec![HArg { code: HCode::Fixed(w.clone()), vars: None, tuple: None }, HArg { code: HCode::Fixed(w), vars: None, tuple: None }]));
            }
            Arm::With { patterns, guard, ambiguous, .. } => (patterns, guard, ambiguous),
        };
        let mut pats = Vec::new();
        for p in patterns {
            pats.push(self.norm(p)?);
        }
        let input = self.input.clone();
        let (mut parts, sel): (Vec<String>, Option<HArg>);
        if let Some(m) = ambiguous {
            // ts-pattern: 인자가 셋이고 가운데가 함수면 가드, 아니면 두 패턴. 타입 정보가 없어 실행 때 가릅니다.
            let mref = syn_ref(m)?;
            let mcode = self.reference(&mref);
            let o = self.tmp("sels");
            let h = self.tmp("hasSel");
            let sink = Sink { fin: false, kind: SinkKind::ArmObj { o: o.clone(), h: h.clone() } };
            let c0 = self.cond(&pats[0], &input, &sink)?;
            let w = self.input_whole();
            let c0b = self.cond(&pats[0], &input, &sink)?;
            let cm = self.cond(&Pat::MaybePrim(mref), &input, &sink)?;
            parts = vec![format!("({o} = {{}}, {h} = false, typeof {mcode} === \"function\" ? ({} && {mcode}({w})) : ({} || {}))", paren(&c0), paren(&c0b), paren(&cm))];
            sel = Some(HArg { code: HCode::ArmObj { o, h }, vars: None, tuple: None });
        } else if pats.len() == 1 && !dynamic_keys(&pats[0]) {
            let p = &pats[0];
            let keys = write_keys(p);
            if keys.is_empty() {
                parts = self.parts(p, &input, &Sink::discard())?;
                sel = None;
            } else {
                let lazy = if guard.is_some() || calls_user(p) { HashSet::new() } else { lazy_keys(p) };
                let mut vars = HashMap::new();
                for k in keys.iter().filter(|k| !lazy.contains(*k)) {
                    let hint = if k == ANON { "sel".to_string() } else { format!("sel_{}", safe(k)) };
                    vars.insert(k.clone(), self.tmp(&hint));
                }
                let exprs = Rc::new(RefCell::new(vars.clone()));
                let sink = Sink { fin: true, kind: SinkKind::Lazy { vars, lazy: lazy.clone(), exprs: exprs.clone() } };
                parts = self.parts(p, &input, &sink)?;
                sel = Some(if exprs.borrow().contains_key(ANON) || lazy.contains(ANON) {
                    HArg { code: HCode::SelAnon(exprs.clone()), vars: None, tuple: None }
                } else {
                    HArg { code: HCode::SelObj { keys, exprs: exprs.clone() }, vars: Some(exprs), tuple: None }
                });
            }
        } else if pats.iter().all(|p| key_parts(p).is_empty()) {
            let mut cs = Vec::new();
            for p in &pats {
                cs.push(paren(&self.cond(p, &input, &Sink::discard())?));
            }
            parts = vec![cs.join(" || ")];
            sel = None;
        } else {
            let o = self.tmp("sels");
            let h = self.tmp("hasSel");
            let sink = Sink { fin: false, kind: SinkKind::ArmObj { o: o.clone(), h: h.clone() } };
            let mut cs = Vec::new();
            for p in &pats {
                cs.push(paren(&self.cond(p, &input, &sink)?));
            }
            parts = vec![format!("({o} = {{}}, {h} = false, {})", cs.join(" || "))];
            sel = Some(HArg { code: HCode::ArmObj { o, h }, vars: None, tuple: None });
        }
        if let Some(g) = guard {
            let r = self.reference(&syn_ref(g)?);
            let w = self.input_whole();
            parts.push(format!("{r}({w})"));
        }
        let parts = parts.into_iter().filter(|x| x != "true").collect();
        Ok((parts, vec![sel.unwrap_or_else(|| whole_arg.clone()), whole_arg]))
    }

    fn emit_arms(&mut self, arms: &[ArmOut], depth: usize) -> Vec<String> {
        let mut out = Vec::new();
        let mut i = 0;
        while i < arms.len() {
            let a = &arms[i];
            if depth == 0 {
                out.extend(a.evals.clone());
            }
            let Some(head) = a.parts.get(depth) else {
                out.push(format!("{{\n{}\n}}", a.body));
                i += 1;
                continue;
            };
            // 같은 순수 식을 리터럴과 === 로 비교하는 갈래가 셋 이상 이어지면 switch(TS 코어와 같음).
            if let Some((code, end)) = self.switch_run(arms, i, depth) {
                out.push(code);
                i = end;
                continue;
            }
            let mut j = i + 1;
            if shareable(head) {
                while j < arms.len() && arms[j].evals.is_empty() && arms[j].parts.get(depth) == Some(head) {
                    j += 1;
                }
            }
            if j - i == 1 {
                out.push(format!("if ({}) {{\n{}\n}}", and(&a.parts[depth..]), a.body));
            } else {
                let inner = self.emit_arms(&arms[i..j], depth + 1).join("\n");
                out.push(format!("if ({head}) {{\n{inner}\n}}"));
            }
            i = j;
        }
        out
    }

    fn switch_run(&mut self, arms: &[ArmOut], i: usize, depth: usize) -> Option<(String, usize)> {
        if depth == 0 && !arms[i].evals.is_empty() {
            return None;
        }
        let lead = |k: usize| arms.get(k).and_then(|a| a.parts.get(depth)).and_then(|p| case_of(p));
        let (subject, _) = lead(i)?;
        let mut j = i;
        while j < arms.len() && (j == i || arms[j].evals.is_empty()) && lead(j).map(|(s, _)| s == subject).unwrap_or(false) {
            j += 1;
        }
        if j - i < 3 {
            return None;
        }
        // 값마다 그 값에 맞는 갈래(원래 순서)를 모으고, 갈래 목록이 같은 값끼리 case 라벨을 이어 붙입니다(TS 와 같음).
        let mut by_value: Vec<(String, Vec<usize>)> = Vec::new();
        for k in i..j {
            for v in lead(k).unwrap().1 {
                match by_value.iter_mut().find(|(x, _)| *x == v) {
                    Some((_, ks)) => ks.push(k),
                    None => by_value.push((v, vec![k])),
                }
            }
        }
        let mut groups: Vec<(Vec<String>, Vec<usize>)> = Vec::new();
        for (v, ks) in by_value {
            match groups.iter_mut().find(|(_, g)| *g == ks) {
                Some((vs, _)) => vs.push(v),
                None => groups.push((vec![v], ks)),
            }
        }
        let mut body = Vec::new();
        for (values, ks) in &groups {
            let list: Vec<ArmOut> = ks.iter().map(|k| ArmOut { parts: arms[*k].parts.clone(), body: arms[*k].body.clone(), evals: vec![] }).collect();
            let inner = self.emit_arms(&list, depth + 1).join("\n");
            let labels = values.iter().map(|v| format!("case {v}:")).collect::<Vec<_>>().join(" ");
            body.push(format!("{labels} {{\n{inner}\nbreak;\n}}"));
        }
        Some((format!("switch ({subject}) {{\n{}\n}}", body.join("\n")), j))
    }

    fn parts(&mut self, p: &Pat, v: &V, sink: &Sink) -> R<Vec<String>> {
        if let Pat::Obj(props) = p {
            return self.obj_parts(props, v, sink);
        }
        if let (Pat::Tuple(items), Some(t)) = (p, &v.tuple) {
            if t.len() != items.len() {
                return Ok(vec!["false".into()]);
            }
            let mut out = Vec::new();
            for (item, tv) in items.iter().zip(t.clone()) {
                out.extend(self.parts(item, &tv, sink)?);
            }
            return Ok(out);
        }
        Ok(vec![self.cond(p, v, sink)?])
    }

    fn terminal(&mut self, mode: Mode) -> R<String> {
        let tuple = self.input.tuple.clone();
        let whole = HArg { code: HCode::Whole, vars: None, tuple: tuple.clone() };
        match &self.site.terminal {
            Terminal::None => Ok(String::new()),
            Terminal::Otherwise(h) | Terminal::Exhaustive(Some(h)) => Ok(format!("{{\n{}\n}}", self.handler(h, &[whole], mode, &[])?)),
            _ => {
                let value = match &tuple {
                    Some(t) => format!("[{}]", t.iter().map(|e| self.vcode(e)).collect::<Vec<_>>().join(", ")),
                    None => self.input_whole(),
                };
                let ne = self.host.non_exhaustive_error();
                Ok(format!("throw new {ne}({value});"))
            }
        }
    }

    // ── 핸들러 ───────────────────────────────────────────────────

    fn handler(&mut self, h: &Syn, args: &[HArg], mode: Mode, tail: &[String]) -> R<String> {
        if let Syn::Hole { facts, .. } = h {
            if let Some(f) = facts.func.clone() {
                if can_inline(&f, mode) && !(f.body_kind == BodyKind::Block && !tail.is_empty()) {
                    let mut binds = Vec::new();
                    for (i, p) in f.params.iter().enumerate() {
                        binds.push(self.bind_param(p, args.get(i)));
                    }
                    let binds = binds.join("\n");
                    if f.body_kind == BodyKind::Block {
                        return Ok(format!("{binds}\n{{\n{};\n}}\nreturn;", body_name(f.body_hole)));
                    }
                    return Ok(format!("{binds}\n{}", self.finish(&hole_name(f.body_hole), mode, tail)));
                }
            }
        }
        let r = self.reference(&syn_ref(h)?);
        let a = args.iter().map(|a| self.harg(a)).collect::<Vec<_>>().join(", ");
        Ok(self.finish(&format!("{r}({a})"), mode, tail))
    }

    fn finish(&mut self, value: &str, mode: Mode, tail: &[String]) -> String {
        let rest = if tail.is_empty() { String::new() } else { format!("{}\n", tail.join("\n")) };
        match mode {
            Mode::Return => {
                if rest.is_empty() {
                    return format!("return {value};");
                }
                let r = self.host.fresh("ret");
                format!("const {r} = {value};\n{rest}return {r};")
            }
            Mode::Assign => format!("{} = {value};\n{rest}break {};", self.result_var.clone().unwrap(), self.label.clone().unwrap()),
            Mode::Statement => format!("{value};\n{rest}break {};", self.label.clone().unwrap()),
        }
    }

    fn bind_param(&mut self, p: &Param, arg: Option<&HArg>) -> String {
        match p {
            Param::Obj { props: Some(props), .. } if arg.and_then(|a| a.vars.as_ref()).map(|vs| props.iter().all(|(k, _)| vs.borrow().contains_key(k))).unwrap_or(false) => {
                let vars = arg.unwrap().vars.clone().unwrap();
                let vars = vars.borrow();
                props.iter().map(|(k, local)| format!("let {local} = {};", vars.get(k).map(String::as_str).unwrap_or("void 0"))).collect::<Vec<_>>().join("\n")
            }
            Param::Arr { elems: Some(elems), .. } if arg.and_then(|a| a.tuple.as_ref()).is_some() => {
                let tuple = arg.unwrap().tuple.clone().unwrap();
                let mut out = Vec::new();
                for (i, e) in elems.iter().enumerate() {
                    if let Some(e) = e {
                        let v = tuple.get(i).map(|t| self.vcode(t)).unwrap_or_else(|| "void 0".into());
                        out.push(format!("let {e} = {v};"));
                    }
                }
                out.join("\n")
            }
            Param::Id { text, .. } | Param::Obj { text, .. } | Param::Arr { text, .. } => {
                let v = match arg {
                    Some(a) => self.harg(a),
                    None => "void 0".into(),
                };
                format!("let {text} = {v};")
            }
            Param::Complex => unreachable!("complex 매개변수는 인라인하지 않습니다"),
        }
    }

    fn harg(&mut self, a: &HArg) -> String {
        match &a.code {
            HCode::Whole => self.input_whole(),
            HCode::Fixed(s) => s.clone(),
            // 조건이 정적으로 거짓이면(예: 길이가 다른 튜플) 고른 값의 식이 기록되지 않습니다. 그 갈래는 실행되지 않으므로
            // TypeScript 코어처럼 undefined 로 둡니다.
            HCode::SelAnon(exprs) => exprs.borrow().get(ANON).cloned().unwrap_or_else(|| "void 0".into()),
            HCode::SelObj { keys, exprs } => {
                let e = exprs.borrow();
                format!("{{ {} }}", keys.iter().map(|k| format!("{}: {}", json(k), e.get(k).map(String::as_str).unwrap_or("void 0"))).collect::<Vec<_>>().join(", "))
            }
            HCode::ArmObj { o, h } => {
                let w = self.input_whole();
                let a = json(ANON);
                format!("{h} ? ({a} in {o} ? {o}[{a}] : {o}) : {w}")
            }
        }
    }

    // ── 저장소 ───────────────────────────────────────────────────

    fn write(&mut self, s: &Sink, k: &str, v: &str) -> Option<String> {
        match &s.kind {
            SinkKind::Discard => None,
            SinkKind::Vars(vars) => Some(format!("{} = {v}", vars[k])),
            SinkKind::Lazy { vars, lazy, exprs } => {
                if lazy.contains(k) {
                    exprs.borrow_mut().insert(k.to_string(), v.to_string());
                    None
                } else {
                    Some(format!("{} = {v}", vars[k]))
                }
            }
            SinkKind::ArmObj { o, h } => Some(format!("{} = {v}, {h} = true", access(o, k))),
            SinkKind::Obj(obj) => Some(format!("{} = {v}", access(obj, k))),
            SinkKind::Push(vars) => Some(format!("{}.push({v})", vars[k])),
            SinkKind::PushOrdered(p) => Some(format!("({p}[{0}] || ({p}[{0}] = [])).push({v})", json(k))),
            SinkKind::View(inner) => self.write(inner, k, v),
        }
    }

    fn merge(&mut self, s: &Sink, l: &str) -> Option<String> {
        match &s.kind {
            SinkKind::ArmObj { o, h } => {
                let m = self.helper("merge");
                Some(format!("{h} = {m}({o}, {l}) || {h}"))
            }
            SinkKind::Obj(obj) => {
                let m = self.helper("merge");
                Some(format!("{m}({obj}, {l})"))
            }
            SinkKind::PushOrdered(p) => {
                let m = self.helper("push");
                Some(format!("{m}({p}, {l})"))
            }
            _ => None,
        }
    }

    fn write_dyn(&self, s: &Sink, k: &str, v: &str) -> Option<String> {
        match &s.kind {
            SinkKind::ArmObj { o, h } => Some(format!("{o}[{k}] = {v}, {h} = true")),
            SinkKind::Obj(obj) => Some(format!("{obj}[{k}] = {v}")),
            SinkKind::PushOrdered(p) => Some(format!("({p}[{k}] || ({p}[{k}] = [])).push({v})")),
            _ => None,
        }
    }

    fn commit_obj(&mut self, s: &Sink, obj: &str, keys: &[String]) -> String {
        if s.is_discard() {
            return "true".into();
        }
        if let Some(m) = self.merge(s, obj) {
            return format!("({m}, true)");
        }
        let mut ws = Vec::new();
        for k in keys {
            if let Some(w) = self.write(s, k, &format!("{obj}[{}]", json(k))) {
                ws.push(format!("({} in {obj} && ({w}))", json(k)));
            }
        }
        if ws.is_empty() { "true".into() } else { format!("({}, true)", ws.join(", ")) }
    }

    fn commit(&mut self, s: &Sink, keys: &[String], local: &HashMap<String, String>) -> String {
        let mut ws = Vec::new();
        for k in keys {
            if let Some(w) = self.write(s, k, &local[k]) {
                ws.push(w);
            }
        }
        if ws.is_empty() { "true".into() } else { format!("({}, true)", ws.join(", ")) }
    }

    fn helper(&mut self, kind: &'static str) -> String {
        if let Some(n) = self.helpers.get(kind) {
            return n.clone();
        }
        let name = self.host.fresh(if kind == "merge" { "mergeSelections" } else { "pushSelections" });
        self.helpers.insert(kind, name.clone());
        self.hoisted.push(if kind == "merge" {
            format!("function {name}(o, l) {{\nlet any = false;\nfor (const k of Object.keys(l)) {{\no[k] = l[k];\nany = true;\n}}\nreturn any;\n}}")
        } else {
            format!("function {name}(o, l) {{\nfor (const k of Object.keys(l)) (o[k] || (o[k] = [])).push(l[k]);\n}}")
        });
        name
    }

    // ── 패턴 → 조건식 ─────────────────────────────────────────────

    fn cond(&mut self, p: &Pat, v: &V, sink: &Sink) -> R<String> {
        let c = |g: &mut Self| g.vcode(v);
        Ok(match p {
            Pat::Any => "true".into(),
            Pat::Lit(l) => lit_cond(&c(self), l),
            Pat::Value(r, eq) => {
                let x = c(self);
                let rc = self.reference(r);
                if *eq == Eq::Strict { format!("{x} === {rc}") } else { format!("Object.is({x}, {rc})") }
            }
            Pat::Runtime(r) => self.runtime_match(r, v, sink)?,
            Pat::MaybePrim(r) => {
                // 원시값(또는 null)이면 Object.is, 아니면 패턴이라 런타임으로 맞춥니다(ts-pattern 의 isMatcher·isObject 검사와 같음).
                let rc = self.reference(r);
                let x = c(self);
                let rt = self.runtime_match(r, v, sink)?;
                format!("({rc} === null || typeof {rc} !== \"object\" && typeof {rc} !== \"function\" ? Object.is({x}, {rc}) : {})", paren(&rt))
            }
            Pat::IfDefined(r, q) => {
                let rc = self.reference(r);
                format!("({rc} === void 0 || {})", paren(&self.cond(q, v, sink)?))
            }
            Pat::Typeof(t) => format!("typeof {} === \"{t}\"", c(self)),
            Pat::Nullish => format!("{} == null", c(self)),
            Pat::NonNullable => format!("{} != null", c(self)),
            Pat::Guard(r) => {
                let rc = self.reference(r);
                format!("{rc}({})", c(self))
            }
            Pat::InstanceOf(r) => {
                let rc = self.reference(r);
                format!("{} instanceof {rc}", c(self))
            }
            Pat::Check(kind, args) => {
                let x = c(self);
                self.check(kind, args, &x)
            }
            Pat::Obj(props) => and(&self.obj_parts(props, v, sink)?),
            Pat::Tuple(items) => self.tuple(items, v, sink)?,
            Pat::Not(q) => format!("!{}", paren(&self.cond(q, v, &Sink::discard())?)),
            Pat::Shape(q) => self.cond(q, v, &Sink::discard())?,
            Pat::And(ps) => {
                let ps = ps.clone();
                self.buffered(p, sink, &mut |g, s| {
                    let mut cs = Vec::new();
                    for q in &ps {
                        cs.push(g.cond(q, v, s)?);
                    }
                    Ok(and(&cs))
                })?
            }
            Pat::Select(key, q) => {
                let (key, q) = (key.clone(), q.clone());
                self.buffered(p, sink, &mut |g, s| {
                    let x = g.vcode(v);
                    let w = g.write(s, &key, &x);
                    let first = match w {
                        None => "true".to_string(),
                        Some(w) => format!("({w}, true)"),
                    };
                    let second = match &q {
                        Some(q) => g.cond(q, v, s)?,
                        None => "true".into(),
                    };
                    Ok(and(&[first, second]))
                })?
            }
            Pat::Optional(q) => self.optional(q, v, sink)?,
            Pat::Or(ps) => self.or(ps, &selection_keys(p), v, sink)?,
            Pat::Array(q) => {
                let x = c(self);
                let is = format!("Array.isArray({x})");
                match q {
                    None => is,
                    Some(q) => and(&[is, self.lp("array", &x, &[q.as_ref().clone()], sink)?]),
                }
            }
            Pat::Set(q) => {
                let x = c(self);
                let is = format!("{x} instanceof Set");
                match q {
                    None => is,
                    Some(q) => and(&[is, self.lp("set", &x, &[q.as_ref().clone()], sink)?]),
                }
            }
            Pat::Map(kv) => {
                let x = c(self);
                let is = format!("{x} instanceof Map");
                match kv {
                    None => is,
                    Some((k, val)) => and(&[is, self.lp("map", &x, &[k.as_ref().clone(), val.as_ref().clone()], sink)?]),
                }
            }
            Pat::Record(k, val) => {
                let x = c(self);
                let is = format!("typeof {x} === \"object\" && {x} !== null && !Array.isArray({x})");
                and(&[is, self.lp("record", &x, &[k.as_ref().clone(), val.as_ref().clone()], sink)?])
            }
            Pat::VTuple { start, rest, end } => {
                let x = c(self);
                let (s, e) = (start.len(), end.len());
                let mut parts = vec![format!("Array.isArray({x})"), format!("{x}.length >= {}", s + e)];
                for (i, item) in start.iter().enumerate() {
                    parts.push(self.child(item, &format!("{x}[{i}]"), sink, false)?);
                }
                for (j, item) in end.iter().enumerate() {
                    parts.push(self.child(item, &format!("{x}[{x}.length - {}]", e - j), sink, false)?);
                }
                let slice = if e == 0 { format!("{x}.slice({s})") } else { format!("{x}.slice({s}, -{e})") };
                parts.push(self.child(rest, &slice, sink, true)?);
                and(&parts)
            }
        })
    }

    fn obj_parts(&mut self, props: &[(PKey, Pat)], v: &V, sink: &Sink) -> R<Vec<String>> {
        let x = self.vcode(v);
        let mut parts = Vec::new();
        if !v.obj {
            parts.push(format!("typeof {x} === \"object\" && {x} !== null"));
        }
        for (key, sub) in props {
            let (k, read) = match key {
                PKey::Name(n) => (json(n), access(&x, n)),
                PKey::Sym(r) => {
                    let rc = self.reference(r);
                    (rc.clone(), format!("{x}[{rc}]"))
                }
            };
            match sub {
                Pat::Runtime(r) | Pat::MaybePrim(r) if self.host.has_runtime() => {
                    let f = self.host.runtime("isOptional").unwrap();
                    let rc = self.reference(r);
                    parts.push(format!("({k} in {x} || {f}({rc}))"));
                }
                Pat::Optional(_) => {}
                _ if !rejects_undefined(sub) => parts.push(format!("{k} in {x}")),
                _ => {}
            }
            parts.push(self.child(sub, &read, sink, false)?);
        }
        Ok(parts)
    }

    fn tuple(&mut self, items: &[Pat], v: &V, sink: &Sink) -> R<String> {
        if let Some(t) = &v.tuple {
            if t.len() != items.len() {
                return Ok("false".into());
            }
            let mut cs = Vec::new();
            for (item, tv) in items.iter().zip(t.clone()) {
                cs.push(self.cond(item, &tv, sink)?);
            }
            return Ok(and(&cs));
        }
        let x = self.vcode(v);
        let mut parts = vec![format!("Array.isArray({x})"), format!("{x}.length === {}", items.len())];
        for (i, item) in items.iter().enumerate() {
            parts.push(self.child(item, &format!("{x}[{i}]"), sink, false)?);
        }
        Ok(and(&parts))
    }

    fn child(&mut self, sub: &Pat, read: &str, sink: &Sink, force: bool) -> R<String> {
        if !force && single_use(sub) {
            return self.cond(sub, &V::fixed(read), sink);
        }
        let t = self.tmp("v");
        let c = self.cond(sub, &V::fixed(t.clone()), sink)?;
        Ok(format!("({t} = {read}, {c})"))
    }

    fn check(&mut self, kind: &str, args: &[Arg], c: &str) -> String {
        let a: Vec<String> = args.iter().map(|x| match x {
            Arg::Lit(v) => lit_code(v),
            Arg::Ref(r) => self.reference(r),
        }).collect();
        let a0 = a.first().cloned().unwrap_or_else(|| "void 0".into());
        match kind {
            "startsWith" | "endsWith" | "includes" => format!("{c}.{kind}({a0})"),
            "minLength" => format!("{c}.length >= {a0}"),
            "length" => format!("{c}.length === {a0}"),
            "maxLength" => format!("{c}.length <= {a0}"),
            "regex" => format!("!!{c}.match({a0})"),
            "between" => format!("{a0} <= {c} && {} >= {c}", a.get(1).cloned().unwrap_or_else(|| "void 0".into())),
            "lt" => format!("{c} < {a0}"),
            "gt" => format!("{c} > {a0}"),
            "lte" => format!("{c} <= {a0}"),
            "gte" => format!("{c} >= {a0}"),
            "int" => format!("Number.isInteger({c})"),
            "finite" => format!("Number.isFinite({c})"),
            "positive" => format!("{c} > 0"),
            "negative" => format!("{c} < 0"),
            _ => unreachable!(),
        }
    }

    fn buffered(&mut self, p: &Pat, sink: &Sink, body: &mut dyn FnMut(&mut Self, &Sink) -> R<String>) -> R<String> {
        let keys = write_keys(p);
        if sink.fin || key_parts(p).is_empty() {
            return body(self, sink);
        }
        if !dynamic_keys(p) {
            let mut local = HashMap::new();
            for k in &keys {
                local.insert(k.clone(), self.tmp("l"));
            }
            let b = body(self, &Sink { fin: false, kind: SinkKind::Vars(local.clone()) })?;
            let c = self.commit(sink, &keys, &local);
            return Ok(and(&[b, c]));
        }
        let obj = self.tmp("sels");
        let b = body(self, &Sink { fin: false, kind: SinkKind::Obj(obj.clone()) })?;
        let c = self.commit_obj(sink, &obj, &keys);
        Ok(and(&[format!("({obj} = {{}}, true)"), b, c]))
    }

    fn runtime_match(&mut self, r: &Ref, v: &V, sink: &Sink) -> R<String> {
        let Some(f) = self.host.runtime("matchPattern") else {
            return Err(PattyError::new("PATTY002", "빌드 때 모양을 알 수 없는 패턴입니다.", r.facts.loc.clone().or(self.site.loc.clone())));
        };
        if let Some(l) = &r.facts.loc {
            self.runtime_locs.push(l.clone());
        }
        let rc = self.reference(r);
        let x = self.vcode(v);
        if sink.is_discard() {
            return Ok(format!("{f}({rc}, {x})"));
        }
        let k = self.host.fresh("k");
        let val = self.host.fresh("x");
        let w = self.write_dyn(sink, &k, &val).expect("patty: 런타임 패턴의 선택을 받을 저장소가 순서를 지키지 않습니다");
        Ok(format!("{f}({rc}, {x}, ({k}, {val}) => {{\n{w};\n}})"))
    }

    fn keys_expr(&mut self, p: &Pat) -> String {
        let parts = key_parts(p);
        let mut xs = Vec::new();
        for part in parts {
            match part {
                KeyPart::Key(k) => xs.push(json(&k)),
                KeyPart::Runtime(r) => {
                    let f = self.host.runtime("getSelectionKeys").unwrap();
                    let rc = self.reference(&r);
                    xs.push(format!("...{f}({rc})"));
                }
            }
        }
        format!("[{}]", xs.join(", "))
    }

    fn for_keys(&mut self, p: &Pat, sink: &Sink, value: &str) -> String {
        let k = self.host.fresh("k");
        let w = self.write_dyn(sink, &k, value).expect("patty: 런타임 키를 쓸 저장소가 순서를 지키지 않습니다");
        let ke = self.keys_expr(p);
        format!("({ke}.forEach(({k}) => {{\n{w};\n}}), true)")
    }

    fn optional(&mut self, sub: &Pat, v: &V, sink: &Sink) -> R<String> {
        let keys = selection_keys(sub);
        let undef = if sink.is_discard() || key_parts(sub).is_empty() {
            "true".to_string()
        } else if has_runtime_keys(sub) {
            self.for_keys(sub, sink, "void 0")
        } else {
            let ws: Vec<String> = keys.iter().filter_map(|k| self.write(sink, k, "void 0")).collect();
            format!("({}, true)", if ws.is_empty() { "void 0".to_string() } else { ws.join(", ") })
        };
        let sub2 = sub.clone();
        let matched = self.buffered(sub, sink, &mut |g, s| g.cond(&sub2, v, s))?;
        let x = self.vcode(v);
        Ok(format!("({x} === void 0 ? {undef} : {})", paren(&matched)))
    }

    fn or(&mut self, ps: &[Pat], keys: &[String], v: &V, sink: &Sink) -> R<String> {
        let union = Pat::Or(ps.to_vec());
        if key_parts(&union).is_empty() || sink.is_discard() {
            let mut cs = Vec::new();
            for q in ps {
                cs.push(paren(&self.cond(q, v, &Sink::discard())?));
            }
            return Ok(cs.join(" || "));
        }
        if has_runtime_keys(&union) {
            let obj = self.tmp("u");
            let local = Sink { fin: false, kind: SinkKind::Obj(obj.clone()) };
            let fk = self.for_keys(&union, &local, "void 0");
            let mut cs = Vec::new();
            for q in ps {
                cs.push(paren(&self.cond(q, v, &local)?));
            }
            let c = self.commit_obj(sink, &obj, keys);
            return Ok(and(&[format!("(({obj} = {{}}, {fk}), {})", cs.join(" || ")), c]));
        }
        if sink.fin {
            let view = Sink { fin: false, kind: SinkKind::View(Box::new(sink.clone())) };
            let init: Vec<String> = keys.iter().filter_map(|k| self.write(sink, k, "void 0")).collect();
            let mut cs = Vec::new();
            for q in ps {
                cs.push(paren(&self.cond(q, v, &view)?));
            }
            return Ok(format!("({}, {})", init.join(", "), cs.join(" || ")));
        }
        let mut local = HashMap::new();
        for k in keys {
            local.insert(k.clone(), self.tmp("u"));
        }
        let view = Sink { fin: false, kind: SinkKind::Vars(local.clone()) };
        let init = keys.iter().map(|k| format!("{} = void 0", local[k])).collect::<Vec<_>>().join(", ");
        let mut cs = Vec::new();
        for q in ps {
            cs.push(paren(&self.cond(q, v, &view)?));
        }
        let c = self.commit(sink, keys, &local);
        Ok(and(&[format!("({init}, {})", cs.join(" || ")), c]))
    }

    // ── 컬렉션 루프 ───────────────────────────────────────────────

    fn lp(&mut self, kind: &'static str, coll: &str, subs: &[Pat], sink: &Sink) -> R<String> {
        let uniq = |xs: Vec<String>| {
            let mut out: Vec<String> = Vec::new();
            for x in xs {
                if !out.contains(&x) {
                    out.push(x);
                }
            }
            out
        };
        let keys = if sink.is_discard() { vec![] } else { uniq(subs.iter().flat_map(write_keys).collect()) };
        let source_keys = if sink.is_discard() { vec![] } else { uniq(subs.iter().flat_map(selection_keys).collect()) };
        let hoist = subs.iter().all(|q| self.hoistable(q));
        let ordered = (!keys.is_empty() || subs.iter().any(has_runtime_keys)) && !sink.is_discard() && (subs.iter().any(dynamic_keys) || source_keys != keys);
        if ordered {
            return self.loop_ordered(kind, coll, subs, sink, hoist, &source_keys);
        }
        let mut local = HashMap::new();
        for k in &keys {
            local.insert(k.clone(), self.tmp("arr"));
        }
        let params: Vec<String> = keys.iter().map(|k| if hoist { self.host.fresh(&format!("l_{}", safe(k))) } else { local[k].clone() }).collect();
        let sink_vars: HashMap<String, String> = keys.iter().cloned().zip(params.iter().cloned()).collect();
        let elem = if keys.is_empty() { Sink::discard() } else { Sink { fin: false, kind: SinkKind::Push(sink_vars) } };
        let outer = std::mem::take(&mut self.lets);
        if !hoist {
            self.lets = outer.clone();
        }
        let a = self.host.fresh("c");
        let body = self.loop_body(kind, &a, subs, &elem)?;
        let inner = std::mem::replace(&mut self.lets, outer);
        let call = if hoist {
            let name = self.host.fresh(&format!("every_{kind}"));
            let ps = std::iter::once(a.clone()).chain(params.iter().cloned()).collect::<Vec<_>>().join(", ");
            let lets = if inner.is_empty() { String::new() } else { format!("let {};\n", inner.join(", ")) };
            self.hoisted.push(format!("function {name}({ps}) {{\n{lets}{body}\nreturn true;\n}}"));
            format!("{name}({})", std::iter::once(coll.to_string()).chain(keys.iter().map(|k| local[k].clone())).collect::<Vec<_>>().join(", "))
        } else {
            self.lets = inner;
            format!("(({a}) => {{\n{body}\nreturn true;\n}})({coll})")
        };
        if keys.is_empty() {
            return Ok(call);
        }
        let init = keys.iter().map(|k| format!("{} = []", local[k])).collect::<Vec<_>>().join(", ");
        let mut ws = Vec::new();
        for k in &keys {
            if let Some(w) = self.write(sink, k, &local[k].clone()) {
                let present = if kind == "array" { format!("({coll}.length === 0 || {}.length > 0)", local[k]) } else { format!("{}.length > 0", local[k]) };
                ws.push(format!("({present} && ({w}))"));
            }
        }
        if ws.is_empty() {
            return Ok(format!("({init}, {call})"));
        }
        Ok(format!("({init}, {call}) && ({}, true)", ws.join(", ")))
    }

    fn loop_ordered(&mut self, kind: &'static str, coll: &str, subs: &[Pat], sink: &Sink, hoist: bool, source_keys: &[String]) -> R<String> {
        let obj = self.tmp("sels");
        let param = if hoist { self.host.fresh("l") } else { obj.clone() };
        let push = Sink { fin: false, kind: SinkKind::PushOrdered(param.clone()) };
        let outer = std::mem::take(&mut self.lets);
        if !hoist {
            self.lets = outer.clone();
        }
        let a = self.host.fresh("c");
        let body = self.loop_body(kind, &a, subs, &push)?;
        let inner = std::mem::replace(&mut self.lets, outer);
        let call = if hoist {
            let name = self.host.fresh(&format!("every_{kind}"));
            let lets = if inner.is_empty() { String::new() } else { format!("let {};\n", inner.join(", ")) };
            self.hoisted.push(format!("function {name}({a}, {param}) {{\n{lets}{body}\nreturn true;\n}}"));
            format!("{name}({coll}, {obj})")
        } else {
            self.lets = inner;
            format!("(({a}) => {{\n{body}\nreturn true;\n}})({coll})")
        };
        let sub = Pat::And(subs.to_vec());
        let k = self.host.fresh("k");
        let empty = if has_runtime_keys(&sub) {
            let ke = self.keys_expr(&sub);
            format!("Object.fromEntries({ke}.map(({k}) => [{k}, []]))")
        } else {
            format!("{{ {} }}", source_keys.iter().map(|k| format!("{}: []", json(k))).collect::<Vec<_>>().join(", "))
        };
        let init = if kind == "array" { format!("{obj} = {coll}.length === 0 ? {empty} : {{}}") } else { format!("{obj} = {{}}") };
        let c = self.commit_obj(sink, &obj, &write_keys(&sub));
        Ok(format!("({init}, {call}) && {c}"))
    }

    fn loop_body(&mut self, kind: &'static str, a: &str, subs: &[Pat], sink: &Sink) -> R<String> {
        let e = self.host.fresh("e");
        let fail = |c: &str| format!("if (!{}) return false;", paren(c));
        Ok(match kind {
            "array" => {
                let i = self.host.fresh("i");
                let n = self.host.fresh("n");
                let c = self.cond(&subs[0], &V::fixed(e.clone()), sink)?;
                format!("for (let {i} = 0, {n} = {a}.length; {i} < {n}; {i}++) {{\nif (!({i} in {a})) continue;\nconst {e} = {a}[{i}];\n{}\n}}", fail(&c))
            }
            "set" => {
                let c = self.cond(&subs[0], &V::fixed(e.clone()), sink)?;
                format!("for (const {e} of {a}) {{\n{}\n}}", fail(&c))
            }
            "map" => {
                let k = self.host.fresh("k");
                let km = self.host.fresh("km");
                let ck = self.cond(&subs[0], &V::fixed(k.clone()), sink)?;
                let cv = self.cond(&subs[1], &V::fixed(e.clone()), sink)?;
                format!("for (const [{k}, {e}] of {a}.entries()) {{\nconst {km} = {ck};\n{}\n}}", fail(&format!("{} && {km}", paren(&cv))))
            }
            _ => {
                let k = self.host.fresh("k");
                let num = self.host.fresh("num");
                let cm = self.host.fresh("cm");
                let km = self.host.fresh("km");
                let cnum = self.cond(&subs[0], &V::fixed(num.clone()), sink)?;
                let ck = self.cond(&subs[0], &V::fixed(k.clone()), sink)?;
                let cv = self.cond(&subs[1], &V::fixed(e.clone()), sink)?;
                format!(
                    "for (const {k} of Reflect.ownKeys({a})) {{\nconst {num} = typeof {k} === \"string\" && !Number.isNaN(Number({k})) ? Number({k}) : null;\nconst {cm} = {num} !== null ? {} : false;\nconst {km} = {ck};\nconst {e} = {a}[{k}];\n{}\n}}",
                    paren(&cnum),
                    fail(&format!("{} && ({km} || {cm})", paren(&cv)))
                )
            }
        })
    }

    fn hoistable(&self, p: &Pat) -> bool {
        match p {
            Pat::Value(..) | Pat::Runtime(_) | Pat::MaybePrim(_) | Pat::IfDefined(..) | Pat::InstanceOf(_) => false,
            Pat::Guard(r) => r.facts.func.as_ref().map(|f| f.closed).unwrap_or(false),
            Pat::Check(_, args) => args.iter().all(|a| matches!(a, Arg::Lit(_))),
            Pat::Obj(props) => props.iter().all(|(k, q)| matches!(k, PKey::Name(_)) && self.hoistable(q)),
            Pat::Tuple(items) => items.iter().all(|q| self.hoistable(q)),
            Pat::And(ps) | Pat::Or(ps) => ps.iter().all(|q| self.hoistable(q)),
            Pat::Not(q) | Pat::Optional(q) | Pat::Shape(q) => self.hoistable(q),
            Pat::Select(_, q) | Pat::Array(q) | Pat::Set(q) => q.as_ref().map(|q| self.hoistable(q)).unwrap_or(true),
            Pat::Map(kv) => kv.as_ref().map(|(k, v)| self.hoistable(k) && self.hoistable(v)).unwrap_or(true),
            Pat::Record(k, v) => self.hoistable(k) && self.hoistable(v),
            Pat::VTuple { start, rest, end } => start.iter().chain(std::iter::once(rest.as_ref())).chain(end.iter()).all(|q| self.hoistable(q)),
            _ => true,
        }
    }
}

fn arm_handler(arm: &Arm) -> &Syn {
    match arm {
        Arm::With { handler, .. } | Arm::When { handler, .. } => handler,
    }
}

/// `X === 리터럴` 또는 `X === a || X === b …` 조각이면 (대상, case 값들) 입니다(TS 의 caseOf 와 같은 판정).
fn case_of(part: &str) -> Option<(String, Vec<String>)> {
    let mut subject: Option<String> = None;
    let mut values = Vec::new();
    for alt in part.split(" || ") {
        let alt = if alt.starts_with('(') && alt.ends_with(')') && alt.len() >= 2 { &alt[1..alt.len() - 1] } else { alt };
        let (a, b) = alt.split_once(" === ")?;
        let word = !a.is_empty() && a.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$' || c == '.');
        let lit = (b.starts_with('"') && b.ends_with('"') && b.len() >= 2 && !b[1..b.len() - 1].contains(['"', '\\']))
            || ["true", "false", "null", "void 0"].contains(&b)
            || {
                let n = b.strip_prefix('-').unwrap_or(b);
                let (int, frac) = n.split_once('.').map(|(x, y)| (x, Some(y))).unwrap_or((n, None));
                !int.is_empty() && int.chars().all(|c| c.is_ascii_digit()) && frac.map(|f| !f.is_empty() && f.chars().all(|c| c.is_ascii_digit())).unwrap_or(true)
            };
        if !word || !lit || subject.as_deref().map(|s| s != a).unwrap_or(false) {
            return None;
        }
        subject = Some(a.to_string());
        values.push(b.to_string());
    }
    Some((subject?, values))
}

/// 부작용·대입·호출이 없는 검사만 갈래끼리 나눠 씁니다(TS 의 정규식과 같은 판정).
fn shareable(part: &str) -> bool {
    let word = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$' || c == '.');
    if let Some(rest) = part.strip_prefix("typeof ") {
        if let Some((a, b)) = rest.split_once(" === \"object\" && ") {
            if let Some(b) = b.strip_suffix(" !== null") {
                return word(a) && word(b);
            }
        }
        return false;
    }
    if let Some((a, b)) = part.split_once(" === ") {
        let lit = (b.starts_with('"') && b.ends_with('"') && b.len() >= 2 && !b[1..b.len() - 1].contains(['"', '\\']))
            || ["true", "false", "null", "void 0"].contains(&b)
            || { let n = b.strip_prefix('-').unwrap_or(b); !n.is_empty() && n.chars().all(|c| c.is_ascii_digit() || c == '.') && n.chars().filter(|c| *c == '.').count() <= 1 && !n.starts_with('.') && !n.ends_with('.') };
        return word(a) && lit;
    }
    if let Some((a, b)) = part.split_once(" in ") {
        return a.starts_with('"') && a.ends_with('"') && a.len() >= 2 && !a[1..a.len() - 1].contains(['"', '\\']) && word(b);
    }
    false
}

/// 핸들러에서 다시 읽어도 되는 선택 키(한 번만, final 자리에서 고르는 키).
fn lazy_keys(p: &Pat) -> HashSet<String> {
    let mut count: HashMap<String, usize> = HashMap::new();
    let mut dynamic = HashSet::new();
    fn walk(q: &Pat, fin: bool, count: &mut HashMap<String, usize>, dynamic: &mut HashSet<String>) {
        match q {
            Pat::Obj(props) => props.iter().for_each(|(_, x)| walk(x, fin, count, dynamic)),
            Pat::Tuple(items) => items.iter().for_each(|x| walk(x, fin, count, dynamic)),
            Pat::And(ps) => ps.iter().for_each(|x| walk(x, fin, count, dynamic)),
            Pat::Select(k, x) => {
                *count.entry(k.clone()).or_default() += 1;
                if !fin {
                    dynamic.insert(k.clone());
                }
                if let Some(x) = x {
                    walk(x, fin, count, dynamic);
                }
            }
            Pat::Or(ps) => ps.iter().for_each(|x| walk(x, false, count, dynamic)),
            Pat::Optional(x) => walk(x, false, count, dynamic),
            Pat::Array(Some(x)) | Pat::Set(Some(x)) => walk(x, false, count, dynamic),
            Pat::Map(Some((k, v))) | Pat::Record(k, v) => {
                walk(k, false, count, dynamic);
                walk(v, false, count, dynamic);
            }
            Pat::VTuple { start, rest, end } => {
                start.iter().for_each(|x| walk(x, fin, count, dynamic));
                end.iter().for_each(|x| walk(x, fin, count, dynamic));
                walk(rest, fin, count, dynamic);
            }
            _ => {}
        }
    }
    walk(p, true, &mut count, &mut dynamic);
    count.into_iter().filter(|(k, n)| *n == 1 && !dynamic.contains(k)).map(|(k, _)| k).collect()
}

fn calls_user(p: &Pat) -> bool {
    match p {
        Pat::Guard(_) | Pat::InstanceOf(_) | Pat::Runtime(_) | Pat::MaybePrim(_) => true,
        Pat::IfDefined(_, q) | Pat::Not(q) | Pat::Optional(q) | Pat::Shape(q) => calls_user(q),
        Pat::Obj(props) => props.iter().any(|(_, q)| calls_user(q)),
        Pat::Tuple(items) => items.iter().any(calls_user),
        Pat::And(ps) | Pat::Or(ps) => ps.iter().any(calls_user),
        Pat::Select(_, q) | Pat::Array(q) | Pat::Set(q) => q.as_ref().map(|q| calls_user(q)).unwrap_or(false),
        Pat::Map(kv) => kv.as_ref().map(|(k, v)| calls_user(k) || calls_user(v)).unwrap_or(false),
        Pat::Record(k, v) => calls_user(k) || calls_user(v),
        Pat::VTuple { start, rest, end } => start.iter().chain(std::iter::once(rest.as_ref())).chain(end.iter()).any(calls_user),
        _ => false,
    }
}

fn single_use(p: &Pat) -> bool {
    match p {
        Pat::Any | Pat::Typeof(_) | Pat::Nullish | Pat::NonNullable | Pat::Value(..) | Pat::Guard(_) | Pat::InstanceOf(_) | Pat::Runtime(_) => true,
        Pat::Lit(LitV::Num(n)) => !n.is_nan(),
        Pat::Lit(_) => true,
        Pat::Select(_, q) => q.is_none(),
        // 리터럴만의 P.union: 임시 변수 없이 `X === a || X === b` 로 냅니다(switch case 로 접힘).
        Pat::Or(ps) => ps.iter().all(|q| matches!(q, Pat::Lit(_)) && single_use(q)),
        _ => false,
    }
}

fn can_inline(f: &FnFacts, mode: Mode) -> bool {
    if !f.arrow || f.is_async || f.generator {
        return false;
    }
    if f.params.iter().any(|p| matches!(p, Param::Complex)) {
        return false;
    }
    if f.body_kind == BodyKind::Block {
        return mode == Mode::Return && !f.has_var;
    }
    true
}

fn has_await_or_yield(site: &MatchSite) -> bool {
    fn visit(s: &Syn) -> bool {
        match s {
            Syn::Hole { facts, .. } => facts.has_await_or_yield,
            Syn::Obj { props, .. } => props.iter().any(|(k, v)| matches!(k, super::syn::ObjKey::Hole { facts, .. } if facts.has_await_or_yield) || visit(v)),
            Syn::Arr { items, .. } => items.iter().any(visit),
            Syn::Spread(a) => visit(a),
            Syn::Member { obj, .. } => visit(obj),
            Syn::Call { callee, args, .. } => visit(callee) || args.iter().any(visit),
            _ => false,
        }
    }
    if visit(&site.input) {
        return true;
    }
    for a in &site.arms {
        let hit = match a {
            Arm::With { patterns, guard, ambiguous, handler } => patterns.iter().any(visit) || guard.as_ref().map(visit).unwrap_or(false) || ambiguous.as_ref().map(visit).unwrap_or(false) || visit(handler),
            Arm::When { pred, handler } => visit(pred) || visit(handler),
        };
        if hit {
            return true;
        }
    }
    matches!(&site.terminal, Terminal::Otherwise(h) | Terminal::Exhaustive(Some(h)) if visit(h))
}
