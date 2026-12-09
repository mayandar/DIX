// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Sandboxed evaluator for the formula DSL (rpt.rp_functions; ref_functions in DIX_4) -
// port of formula_eval.py. Four stages (inputs, lookups, intermediateMetrics, finalCalculations), each
// a map of name -> an "@(...)" expression or a static JSON value. Expressions: $ARG('key'),
// $REF('ref_id', geoId, year), system.currentYear, dotted / bracket access, arithmetic, comparisons,
// and/or/not, avg sum min max abs round pow len, and "[a..b]" ranges. The text is parsed into a small
// tree and walked here against a fixed scope - there is no path from a formula to anything outside it.
// Values follow Python's rules (int / float, // and % floor, ** right associative, round half to even).

use std::collections::HashMap;

use futures::future::BoxFuture;
use serde_json::{Map, Value, json};

#[derive(Debug, Clone)]
pub struct FormulaError(pub String);

/// Marks an error that is not a formula error in Python (a peer service failing inside $ARG): it
/// leaves evaluate_formula without the "stage.key: " prefix. `clean()` drops the mark.
pub const PASS_THROUGH: char = '\u{1}';

impl FormulaError {
    pub fn clean(&self) -> String {
        self.0.trim_start_matches(PASS_THROUGH).to_string()
    }
}

impl std::fmt::Display for FormulaError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

type FResult<T> = Result<T, FormulaError>;

fn err<T>(m: impl Into<String>) -> FResult<T> {
    Err(FormulaError(m.into()))
}

// ------------------------------------------------------------------ values

#[derive(Debug, Clone, PartialEq)]
pub enum V {
    None,
    Bool(bool),
    Int(i64),
    Float(f64),
    Str(String),
    List(Vec<V>),
    Dict(Vec<(String, V)>),
}

impl V {
    pub fn from_json(v: &Value) -> V {
        match v {
            Value::Null => V::None,
            Value::Bool(b) => V::Bool(*b),
            Value::Number(n) => match n.as_i64() {
                Some(i) if !n.is_f64() => V::Int(i),
                _ => V::Float(n.as_f64().unwrap_or(0.0)),
            },
            Value::String(s) => V::Str(s.clone()),
            Value::Array(a) => V::List(a.iter().map(V::from_json).collect()),
            Value::Object(m) => V::Dict(m.iter().map(|(k, x)| (k.clone(), V::from_json(x))).collect()),
        }
    }

    pub fn to_json(&self) -> Value {
        match self {
            V::None => Value::Null,
            V::Bool(b) => json!(b),
            V::Int(i) => json!(i),
            V::Float(f) => serde_json::Number::from_f64(*f).map(Value::Number).unwrap_or(Value::Null),
            V::Str(s) => json!(s),
            V::List(a) => Value::Array(a.iter().map(V::to_json).collect()),
            V::Dict(m) => Value::Object(m.iter().map(|(k, x)| (k.clone(), x.to_json())).collect()),
        }
    }

    fn type_name(&self) -> &'static str {
        match self {
            V::None => "NoneType",
            V::Bool(_) => "bool",
            V::Int(_) => "int",
            V::Float(_) => "float",
            V::Str(_) => "str",
            V::List(_) => "list",
            V::Dict(_) => "dict",
        }
    }

    fn truthy(&self) -> bool {
        match self {
            V::None => false,
            V::Bool(b) => *b,
            V::Int(i) => *i != 0,
            V::Float(f) => *f != 0.0,
            V::Str(s) => !s.is_empty(),
            V::List(a) => !a.is_empty(),
            V::Dict(m) => !m.is_empty(),
        }
    }

    /// int / float view (bool counts as int, as in Python)
    fn num(&self) -> Option<Num> {
        match self {
            V::Bool(b) => Some(Num::I(*b as i64)),
            V::Int(i) => Some(Num::I(*i)),
            V::Float(f) => Some(Num::F(*f)),
            _ => None,
        }
    }

    /// Python's str() / repr() of the value, as messages show it.
    pub fn py_str(&self) -> String {
        match self {
            V::None => "None".into(),
            V::Bool(b) => (if *b { "True" } else { "False" }).into(),
            V::Int(i) => i.to_string(),
            V::Float(f) => dix_common::jsonx::py_float_repr(*f),
            V::Str(s) => s.clone(),
            V::List(a) => format!("[{}]", a.iter().map(V::py_repr).collect::<Vec<_>>().join(", ")),
            V::Dict(m) => format!("{{{}}}", m.iter().map(|(k, x)| format!("'{k}': {}", x.py_repr())).collect::<Vec<_>>().join(", ")),
        }
    }

    fn py_repr(&self) -> String {
        match self {
            V::Str(s) => format!("'{s}'"),
            other => other.py_str(),
        }
    }
}

#[derive(Clone, Copy)]
enum Num {
    I(i64),
    F(f64),
}

impl Num {
    fn f(self) -> f64 {
        match self {
            Num::I(i) => i as f64,
            Num::F(f) => f,
        }
    }
}

fn unsupported(op: &str, a: &V, b: &V) -> FormulaError {
    FormulaError(format!("could not evaluate: unsupported operand type(s) for {op}: '{}' and '{}'", a.type_name(), b.type_name()))
}

fn py_floor_div_i(a: i64, b: i64) -> i64 {
    let q = a / b;
    if (a % b != 0) && ((a < 0) != (b < 0)) { q - 1 } else { q }
}

fn py_mod_f(a: f64, b: f64) -> f64 {
    let m = a % b;
    if m != 0.0 && ((m < 0.0) != (b < 0.0)) { m + b } else { m }
}

fn binop(op: &str, a: &V, b: &V) -> FResult<V> {
    if let (Some(x), Some(y)) = (a.num(), b.num()) {
        return match (op, x, y) {
            ("+", Num::I(p), Num::I(q)) => Ok(p.checked_add(q).map(V::Int).unwrap_or(V::Float(p as f64 + q as f64))),
            ("-", Num::I(p), Num::I(q)) => Ok(p.checked_sub(q).map(V::Int).unwrap_or(V::Float(p as f64 - q as f64))),
            ("*", Num::I(p), Num::I(q)) => Ok(p.checked_mul(q).map(V::Int).unwrap_or(V::Float(p as f64 * q as f64))),
            ("+", _, _) => Ok(V::Float(x.f() + y.f())),
            ("-", _, _) => Ok(V::Float(x.f() - y.f())),
            ("*", _, _) => Ok(V::Float(x.f() * y.f())),
            ("/", _, _) => {
                if y.f() == 0.0 {
                    return err(if matches!((x, y), (Num::I(_), Num::I(_))) { "could not evaluate: division by zero" } else { "could not evaluate: float division by zero" });
                }
                Ok(V::Float(x.f() / y.f()))
            }
            ("//", Num::I(p), Num::I(q)) => {
                if q == 0 {
                    return err("could not evaluate: integer division or modulo by zero");
                }
                Ok(V::Int(py_floor_div_i(p, q)))
            }
            ("//", _, _) => {
                if y.f() == 0.0 {
                    return err("could not evaluate: float floor division by zero");
                }
                Ok(V::Float((x.f() / y.f()).floor()))
            }
            ("%", Num::I(p), Num::I(q)) => {
                if q == 0 {
                    return err("could not evaluate: integer modulo by zero");
                }
                Ok(V::Int(p - q * py_floor_div_i(p, q)))
            }
            ("%", _, _) => {
                if y.f() == 0.0 {
                    return err("could not evaluate: float modulo");
                }
                Ok(V::Float(py_mod_f(x.f(), y.f())))
            }
            ("**", Num::I(p), Num::I(q)) if q >= 0 => Ok(u32::try_from(q).ok().and_then(|e| p.checked_pow(e)).map(V::Int).unwrap_or(V::Float((p as f64).powf(q as f64)))),
            ("**", _, _) => {
                if x.f() == 0.0 && y.f() < 0.0 {
                    return err("could not evaluate: 0.0 cannot be raised to a negative power");
                }
                let r = x.f().powf(y.f());
                if r.is_nan() && x.f() < 0.0 {
                    return err("could not evaluate: math domain error");
                }
                Ok(V::Float(r))
            }
            _ => Err(unsupported(op, a, b)),
        };
    }
    match (op, a, b) {
        ("+", V::Str(p), V::Str(q)) => Ok(V::Str(format!("{p}{q}"))),
        ("+", V::List(p), V::List(q)) => Ok(V::List(p.iter().chain(q.iter()).cloned().collect())),
        ("*", V::Str(s), n) | ("*", n, V::Str(s)) if matches!(n, V::Int(_) | V::Bool(_)) => {
            let k = n.num().map(|x| x.f() as i64).unwrap_or(0).max(0) as usize;
            Ok(V::Str(s.repeat(k)))
        }
        ("*", V::List(l), n) | ("*", n, V::List(l)) if matches!(n, V::Int(_) | V::Bool(_)) => {
            let k = n.num().map(|x| x.f() as i64).unwrap_or(0).max(0) as usize;
            Ok(V::List((0..k).flat_map(|_| l.iter().cloned()).collect()))
        }
        _ => Err(unsupported(op, a, b)),
    }
}

fn eq(a: &V, b: &V) -> bool {
    match (a.num(), b.num()) {
        (Some(x), Some(y)) => x.f() == y.f(),
        _ => a == b,
    }
}

fn compare(op: &str, a: &V, b: &V) -> FResult<bool> {
    match op {
        "==" => return Ok(eq(a, b)),
        "!=" => return Ok(!eq(a, b)),
        _ => {}
    }
    let ord = match (a.num(), b.num(), a, b) {
        (Some(x), Some(y), _, _) => x.f().partial_cmp(&y.f()),
        (_, _, V::Str(p), V::Str(q)) => Some(p.cmp(q)),
        _ => {
            return err(format!("could not evaluate: '{op}' not supported between instances of '{}' and '{}'", a.type_name(), b.type_name()));
        }
    };
    let Some(o) = ord else { return Ok(false) };
    Ok(match op {
        "<" => o.is_lt(),
        "<=" => o.is_le(),
        ">" => o.is_gt(),
        _ => o.is_ge(),
    })
}

// ------------------------------------------------------------------ syntax tree

#[derive(Debug, Clone)]
enum E {
    Const(V),
    Name(String),
    Attr(Box<E>, String),
    Index(Box<E>, Box<E>),
    List(Vec<E>),
    Bin(String, Box<E>, Box<E>),
    Unary(String, Box<E>),
    Cmp(Box<E>, Vec<(String, E)>),
    Bool(bool, Vec<E>), // true = and
    Call(String, Vec<E>),
}

#[derive(Debug, Clone, PartialEq)]
enum T {
    Num(String),
    Str(String),
    Name(String),
    Op(String),
}

fn tokenize(s: &str) -> FResult<Vec<T>> {
    let c: Vec<char> = s.chars().collect();
    let mut i = 0;
    let mut out = vec![];
    while i < c.len() {
        let ch = c[i];
        if ch.is_whitespace() {
            i += 1;
            continue;
        }
        if ch.is_ascii_digit() || (ch == '.' && c.get(i + 1).is_some_and(|d| d.is_ascii_digit())) {
            let start = i;
            while i < c.len() && (c[i].is_ascii_digit() || c[i] == '_' || c[i] == '.') {
                // stop before a ".." range operator
                if c[i] == '.' && c.get(i + 1) == Some(&'.') {
                    break;
                }
                i += 1;
            }
            if i < c.len() && (c[i] == 'e' || c[i] == 'E') {
                let mut j = i + 1;
                if j < c.len() && (c[j] == '+' || c[j] == '-') {
                    j += 1;
                }
                if j < c.len() && c[j].is_ascii_digit() {
                    i = j;
                    while i < c.len() && c[i].is_ascii_digit() {
                        i += 1;
                    }
                }
            }
            out.push(T::Num(c[start..i].iter().collect()));
            continue;
        }
        if ch.is_alphabetic() || ch == '_' {
            let start = i;
            while i < c.len() && (c[i].is_alphanumeric() || c[i] == '_') {
                i += 1;
            }
            out.push(T::Name(c[start..i].iter().collect()));
            continue;
        }
        if ch == '\'' || ch == '"' {
            let q = ch;
            i += 1;
            let mut s = String::new();
            loop {
                if i >= c.len() {
                    return err("could not parse expression: unterminated string literal (detected at line 1)");
                }
                if c[i] == '\\' && i + 1 < c.len() {
                    s.push(match c[i + 1] {
                        'n' => '\n',
                        't' => '\t',
                        'r' => '\r',
                        x => x,
                    });
                    i += 2;
                    continue;
                }
                if c[i] == q {
                    i += 1;
                    break;
                }
                s.push(c[i]);
                i += 1;
            }
            out.push(T::Str(s));
            continue;
        }
        let two: String = c[i..(i + 2).min(c.len())].iter().collect();
        if ["**", "//", "==", "!=", "<=", ">="].contains(&two.as_str()) {
            out.push(T::Op(two));
            i += 2;
            continue;
        }
        if "+-*/%<>()[].,".contains(ch) {
            out.push(T::Op(ch.to_string()));
            i += 1;
            continue;
        }
        return err("could not parse expression: invalid syntax");
    }
    Ok(out)
}

struct Parser {
    t: Vec<T>,
    i: usize,
}

fn syntax<T>() -> FResult<T> {
    err("could not parse expression: invalid syntax")
}

impl Parser {
    fn peek(&self) -> Option<&T> {
        self.t.get(self.i)
    }
    fn is_op(&self, o: &str) -> bool {
        matches!(self.peek(), Some(T::Op(x)) if x == o)
    }
    fn is_word(&self, w: &str) -> bool {
        matches!(self.peek(), Some(T::Name(x)) if x == w)
    }
    fn eat(&mut self, o: &str) -> FResult<()> {
        if self.is_op(o) {
            self.i += 1;
            Ok(())
        } else {
            syntax()
        }
    }

    fn expr(&mut self) -> FResult<E> {
        let first = self.and()?;
        if !self.is_word("or") {
            return Ok(first);
        }
        let mut v = vec![first];
        while self.is_word("or") {
            self.i += 1;
            v.push(self.and()?);
        }
        Ok(E::Bool(false, v))
    }

    fn and(&mut self) -> FResult<E> {
        let first = self.not()?;
        if !self.is_word("and") {
            return Ok(first);
        }
        let mut v = vec![first];
        while self.is_word("and") {
            self.i += 1;
            v.push(self.not()?);
        }
        Ok(E::Bool(true, v))
    }

    fn not(&mut self) -> FResult<E> {
        if self.is_word("not") {
            self.i += 1;
            return Ok(E::Unary("not".into(), Box::new(self.not()?)));
        }
        self.cmp()
    }

    fn cmp(&mut self) -> FResult<E> {
        let left = self.arith()?;
        let mut rest = vec![];
        while let Some(T::Op(o)) = self.peek().cloned() {
            if !["==", "!=", "<", "<=", ">", ">="].contains(&o.as_str()) {
                break;
            }
            self.i += 1;
            rest.push((o, self.arith()?));
        }
        Ok(if rest.is_empty() { left } else { E::Cmp(Box::new(left), rest) })
    }

    fn arith(&mut self) -> FResult<E> {
        let mut left = self.term()?;
        while let Some(T::Op(o)) = self.peek().cloned() {
            if o != "+" && o != "-" {
                break;
            }
            self.i += 1;
            left = E::Bin(o, Box::new(left), Box::new(self.term()?));
        }
        Ok(left)
    }

    fn term(&mut self) -> FResult<E> {
        let mut left = self.factor()?;
        while let Some(T::Op(o)) = self.peek().cloned() {
            if !["*", "/", "//", "%"].contains(&o.as_str()) {
                break;
            }
            self.i += 1;
            left = E::Bin(o, Box::new(left), Box::new(self.factor()?));
        }
        Ok(left)
    }

    fn factor(&mut self) -> FResult<E> {
        if self.is_op("-") || self.is_op("+") {
            let Some(T::Op(o)) = self.peek().cloned() else { return syntax() };
            self.i += 1;
            return Ok(E::Unary(o, Box::new(self.factor()?)));
        }
        self.power()
    }

    fn power(&mut self) -> FResult<E> {
        let base = self.postfix()?;
        if self.is_op("**") {
            self.i += 1;
            let exp = self.factor()?; // right associative, and -x binds after **
            return Ok(E::Bin("**".into(), Box::new(base), Box::new(exp)));
        }
        Ok(base)
    }

    fn postfix(&mut self) -> FResult<E> {
        let mut e = self.atom()?;
        loop {
            if self.is_op(".") {
                self.i += 1;
                match self.peek().cloned() {
                    Some(T::Name(n)) => {
                        self.i += 1;
                        e = E::Attr(Box::new(e), n);
                    }
                    _ => return syntax(),
                }
            } else if self.is_op("[") {
                self.i += 1;
                let k = self.expr()?;
                self.eat("]")?;
                e = E::Index(Box::new(e), Box::new(k));
            } else if self.is_op("(") {
                let E::Name(f) = e else { return err("only plain function calls are allowed") };
                self.i += 1;
                let mut args = vec![];
                if !self.is_op(")") {
                    args.push(self.expr()?);
                    while self.is_op(",") {
                        self.i += 1;
                        if self.is_op(")") {
                            break;
                        }
                        args.push(self.expr()?);
                    }
                }
                self.eat(")")?;
                e = E::Call(f, args);
            } else {
                return Ok(e);
            }
        }
    }

    fn atom(&mut self) -> FResult<E> {
        match self.peek().cloned() {
            Some(T::Num(n)) => {
                self.i += 1;
                let clean = n.replace('_', "");
                if clean.contains(['.', 'e', 'E']) {
                    clean.parse::<f64>().map(|f| E::Const(V::Float(f))).or_else(|_| syntax())
                } else {
                    Ok(E::Const(clean.parse::<i64>().map(V::Int).unwrap_or_else(|_| V::Float(clean.parse().unwrap_or(f64::INFINITY)))))
                }
            }
            Some(T::Str(s)) => {
                self.i += 1;
                let mut s = s;
                while let Some(T::Str(more)) = self.peek().cloned() {
                    self.i += 1;
                    s.push_str(&more);
                }
                Ok(E::Const(V::Str(s)))
            }
            Some(T::Name(n)) => {
                self.i += 1;
                Ok(match n.as_str() {
                    "True" => E::Const(V::Bool(true)),
                    "False" => E::Const(V::Bool(false)),
                    "None" => E::Const(V::None),
                    "and" | "or" | "not" | "if" | "else" | "lambda" | "in" | "is" => return syntax(),
                    _ => E::Name(n),
                })
            }
            Some(T::Op(o)) if o == "(" => {
                self.i += 1;
                if self.is_op(")") {
                    self.i += 1;
                    return Ok(E::List(vec![]));
                }
                let first = self.expr()?;
                if self.is_op(",") {
                    let mut items = vec![first];
                    while self.is_op(",") {
                        self.i += 1;
                        if self.is_op(")") {
                            break;
                        }
                        items.push(self.expr()?);
                    }
                    self.eat(")")?;
                    return Ok(E::List(items));
                }
                self.eat(")")?;
                Ok(first)
            }
            Some(T::Op(o)) if o == "[" => {
                self.i += 1;
                let mut items = vec![];
                if !self.is_op("]") {
                    items.push(self.expr()?);
                    while self.is_op(",") {
                        self.i += 1;
                        if self.is_op("]") {
                            break;
                        }
                        items.push(self.expr()?);
                    }
                }
                self.eat("]")?;
                Ok(E::List(items))
            }
            _ => syntax(),
        }
    }
}

/// The DSL's non-Python bits as plain syntax: the "@(...)" wrapper goes, "$ARG(" / "$REF(" become
/// "__ARG__(" / "__REF__(", and "[a..b]" ranges become "__RANGE__(a, b)".
pub fn preprocess_expr(expr: &str) -> String {
    let mut e = expr.trim().to_string();
    if e.starts_with("@(") && e.ends_with(')') {
        e = e[2..e.len() - 1].to_string();
    }
    static RANGE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"\[\s*([^\[\]]+?)\s*\.\.\s*([^\[\]]+?)\s*\]").unwrap());
    let e = RANGE.replace_all(&e, "__RANGE__($1, $2)").to_string();
    e.replace("$ARG(", "__ARG__(").replace("$REF(", "__REF__(")
}

fn parse(code: &str) -> FResult<E> {
    let mut p = Parser { t: tokenize(code)?, i: 0 };
    let e = p.expr()?;
    if p.i != p.t.len() {
        return syntax();
    }
    Ok(e)
}

// ------------------------------------------------------------------ evaluation

/// Resolves $ARG(key) and $REF(ref_id, ...) for one evaluation.
pub trait Resolver: Send + Sync {
    fn arg<'a>(&'a self, key: &'a V) -> BoxFuture<'a, FResult<V>>;
    fn reference<'a>(&'a self, args: Vec<V>) -> BoxFuture<'a, FResult<V>>;
}

const ALLOWED: &[&str] = &["inputs", "lookups", "intermediateMetrics", "system"];

fn flatten(args: Vec<V>) -> Vec<V> {
    if args.len() == 1
        && let V::List(l) = &args[0]
    {
        return l.clone();
    }
    args
}

fn check_missing(values: &[&V]) -> FResult<()> {
    if values.iter().any(|v| matches!(v, V::None)) {
        return err("a referenced value is missing (no data for this geography/year) - cannot compute");
    }
    Ok(())
}

fn py_sum(values: &[V]) -> FResult<V> {
    let mut acc = V::Int(0);
    let floats: Vec<f64> = values.iter().filter_map(|v| match v {
        V::Float(f) => Some(*f),
        _ => None,
    }).collect();
    if !floats.is_empty() && values.iter().all(|v| matches!(v, V::Float(_) | V::Int(_) | V::Bool(_))) {
        // Python 3.12+: ints added exactly, then floats compensated, in order
        return Ok(V::Float(dix_common::jsonx::py_sum(values.iter().map(|v| v.num().map(|n| n.f()).unwrap_or(0.0)))));
    }
    for v in values {
        acc = binop("+", &acc, v)?;
    }
    Ok(acc)
}

fn py_round(args: &[V]) -> FResult<V> {
    match args {
        [x] => match x.num() {
            Some(Num::I(i)) => Ok(V::Int(i)),
            Some(Num::F(f)) => {
                let r = f.round();
                let r = if (f - f.trunc()).abs() == 0.5 { 2.0 * (f / 2.0).round() } else { r };
                Ok(V::Int(r as i64))
            }
            None => err(format!("could not evaluate: type {} doesn't define __round__ method", x.type_name())),
        },
        [x, n] => {
            let digits = match n.num() {
                Some(Num::I(d)) => d,
                _ => return err(format!("could not evaluate: '{}' object cannot be interpreted as an integer", n.type_name())),
            };
            match x.num() {
                Some(Num::I(i)) if digits >= 0 => Ok(V::Int(i)),
                Some(v) => {
                    let f = v.f();
                    if digits >= 0 {
                        Ok(V::Float(dix_common::jsonx::py_round(f, digits as usize)))
                    } else {
                        let p = 10f64.powi((-digits) as i32);
                        let r = f / p;
                        let r = if (r - r.trunc()).abs() == 0.5 { 2.0 * (r / 2.0).round() } else { r.round() };
                        Ok(match v {
                            Num::I(_) => V::Int((r * p) as i64),
                            Num::F(_) => V::Float(r * p),
                        })
                    }
                }
                None => err(format!("could not evaluate: type {} doesn't define __round__ method", x.type_name())),
            }
        }
        _ => err(format!("could not evaluate: round() takes at most 2 arguments ({} given)", args.len())),
    }
}

fn min_max(name: &str, args: Vec<V>) -> FResult<V> {
    let vals = flatten(args);
    if vals.is_empty() {
        return err(format!("could not evaluate: {name}() iterable argument is empty"));
    }
    let mut best = vals[0].clone();
    for v in &vals[1..] {
        let better = if name == "min" { compare("<", v, &best)? } else { compare(">", v, &best)? };
        if better {
            best = v.clone();
        }
    }
    Ok(best)
}

struct Eval<'a> {
    scope: &'a HashMap<String, V>,
    res: &'a dyn Resolver,
}

impl Eval<'_> {
    fn eval<'b>(&'b self, e: &'b E) -> BoxFuture<'b, FResult<V>> {
        Box::pin(async move {
            match e {
                E::Const(v) => Ok(v.clone()),
                E::Name(n) => {
                    if !ALLOWED.contains(&n.as_str()) {
                        return err(format!("unknown name '{n}'"));
                    }
                    self.scope.get(n).cloned().ok_or_else(|| FormulaError(format!("'{n}' is not available yet at this stage")))
                }
                E::Attr(obj, attr) => match self.eval(obj).await? {
                    V::Dict(m) => m.iter().find(|(k, _)| k == attr).map(|(_, v)| v.clone()).ok_or_else(|| FormulaError(format!("'{attr}' not found"))),
                    _ => err(format!("cannot access '.{attr}' on a non-object value")),
                },
                E::Index(obj, key) => {
                    let o = self.eval(obj).await?;
                    let k = self.eval(key).await?;
                    let missing = || FormulaError(format!("key '{}' not found", k.py_str()));
                    match (&o, &k) {
                        (V::Dict(m), V::Str(s)) => m.iter().find(|(x, _)| x == s).map(|(_, v)| v.clone()).ok_or_else(missing),
                        (V::List(l), V::Int(_) | V::Bool(_)) => {
                            let i = k.num().map(|n| n.f() as i64).unwrap_or(0);
                            let idx = if i < 0 { l.len() as i64 + i } else { i };
                            l.get(idx as usize).filter(|_| idx >= 0).cloned().ok_or_else(missing)
                        }
                        (V::Str(s), V::Int(i)) => {
                            let chars: Vec<char> = s.chars().collect();
                            let idx = if *i < 0 { chars.len() as i64 + i } else { *i };
                            chars.get(idx as usize).filter(|_| idx >= 0).map(|c| V::Str(c.to_string())).ok_or_else(missing)
                        }
                        _ => Err(missing()),
                    }
                }
                E::List(items) => {
                    let mut out = vec![];
                    for i in items {
                        out.push(self.eval(i).await?);
                    }
                    Ok(V::List(out))
                }
                E::Bin(op, l, r) => {
                    let (a, b) = (self.eval(l).await?, self.eval(r).await?);
                    check_missing(&[&a, &b])?;
                    binop(op, &a, &b)
                }
                E::Unary(op, x) => {
                    let v = self.eval(x).await?;
                    check_missing(&[&v])?;
                    match (op.as_str(), v.num()) {
                        ("not", _) => Ok(V::Bool(!v.truthy())),
                        ("-", Some(Num::I(i))) => Ok(V::Int(-i)),
                        ("-", Some(Num::F(f))) => Ok(V::Float(-f)),
                        ("+", Some(Num::I(i))) => Ok(V::Int(i)),
                        ("+", Some(Num::F(f))) => Ok(V::Float(f)),
                        _ => err(format!("could not evaluate: bad operand type for unary {op}: '{}'", v.type_name())),
                    }
                }
                E::Cmp(first, rest) => {
                    let mut left = self.eval(first).await?;
                    let mut result = true;
                    for (op, comp) in rest {
                        let right = self.eval(comp).await?;
                        check_missing(&[&left, &right])?;
                        if result {
                            result = compare(op, &left, &right)?;
                        }
                        left = right;
                    }
                    Ok(V::Bool(result))
                }
                E::Bool(and, items) => {
                    let mut vals = vec![];
                    for i in items {
                        vals.push(self.eval(i).await?);
                    }
                    Ok(V::Bool(if *and { vals.iter().all(V::truthy) } else { vals.iter().any(V::truthy) }))
                }
                E::Call(f, args) => {
                    let mut a = vec![];
                    for x in args {
                        a.push(self.eval(x).await?);
                    }
                    match f.as_str() {
                        "__ARG__" => {
                            if a.len() != 1 {
                                return err("$ARG() takes exactly one argument");
                            }
                            self.res.arg(&a[0]).await
                        }
                        "__REF__" => {
                            if a.is_empty() {
                                return err("$REF() requires at least a reference id");
                            }
                            self.res.reference(a).await
                        }
                        "__RANGE__" => {
                            if a.len() != 2 {
                                return err("a range needs two bounds");
                            }
                            let int = |v: &V| -> FResult<i64> {
                                match v {
                                    V::Int(i) => Ok(*i),
                                    V::Bool(b) => Ok(*b as i64),
                                    V::Float(f) => Ok(f.trunc() as i64),
                                    V::Str(s) => s.trim().parse::<i64>().map_err(|_| FormulaError(format!("invalid literal for int() with base 10: '{s}'"))),
                                    other => err(format!("int() argument must be a string, a bytes-like object or a real number, not '{}'", other.type_name())),
                                }
                            };
                            let (x, y) = (int(&a[0])?, int(&a[1])?);
                            Ok(V::List((x..=y).map(V::Int).collect()))
                        }
                        "avg" => {
                            let vals: Vec<V> = flatten(a).into_iter().filter(|v| !matches!(v, V::None)).collect();
                            if vals.is_empty() {
                                return err("avg() called with no values");
                            }
                            let n = vals.len() as i64;
                            binop("/", &py_sum(&vals)?, &V::Int(n))
                        }
                        "sum" => py_sum(&flatten(a).into_iter().filter(|v| !matches!(v, V::None)).collect::<Vec<_>>()),
                        "min" | "max" => min_max(f, a),
                        "abs" => match a.as_slice() {
                            [x] => match x.num() {
                                Some(Num::I(i)) => Ok(V::Int(i.abs())),
                                Some(Num::F(v)) => Ok(V::Float(v.abs())),
                                None => err(format!("could not evaluate: bad operand type for abs(): '{}'", x.type_name())),
                            },
                            _ => err(format!("could not evaluate: abs() takes exactly one argument ({} given)", a.len())),
                        },
                        "round" => py_round(&a),
                        "pow" => match a.as_slice() {
                            [x, y] => binop("**", x, y),
                            [x, y, m] => match (x.num(), y.num(), m.num()) {
                                (Some(Num::I(b)), Some(Num::I(e)), Some(Num::I(md))) if e >= 0 && md != 0 => {
                                    let mut r: i128 = 1;
                                    let mut base = (b as i128).rem_euclid(md as i128);
                                    let mut e = e;
                                    while e > 0 {
                                        if e & 1 == 1 {
                                            r = (r * base).rem_euclid(md as i128);
                                        }
                                        base = (base * base).rem_euclid(md as i128);
                                        e >>= 1;
                                    }
                                    let r = r as i64;
                                    Ok(V::Int(if md < 0 && r > 0 { r + md } else { r }))
                                }
                                _ => err("could not evaluate: pow() 3rd argument not allowed unless all arguments are integers"),
                            },
                            _ => err(format!("could not evaluate: pow expected 2 arguments, got {}", a.len())),
                        },
                        "len" => match a.as_slice() {
                            [V::Str(s)] => Ok(V::Int(s.chars().count() as i64)),
                            [V::List(l)] => Ok(V::Int(l.len() as i64)),
                            [V::Dict(m)] => Ok(V::Int(m.len() as i64)),
                            [x] => err(format!("could not evaluate: object of type '{}' has no len()", x.type_name())),
                            _ => err(format!("could not evaluate: len() takes exactly one argument ({} given)", a.len())),
                        },
                        other => err(format!("function '{other}' is not available")),
                    }
                }
            }
        })
    }
}

pub const STAGES: &[&str] = &["inputs", "lookups", "intermediateMetrics", "finalCalculations"];

/// Evaluates a formula's stages in order, each stage's results available (by name) to every later
/// stage. Returns {stage: {key: value}} for every stage that has entries.
pub async fn evaluate_formula(formula: &Value, current_year: i64, res: &dyn Resolver) -> FResult<Map<String, Value>> {
    let mut scope: HashMap<String, V> = HashMap::new();
    scope.insert("system".into(), V::Dict(vec![("currentYear".into(), V::Int(current_year))]));
    let mut out = Map::new();
    for stage in STAGES {
        let Some(def) = formula.get(*stage).filter(|d| crate::truthy(d)) else { continue };
        let Some(def) = def.as_object() else { return err(format!("'{stage}' must be an object")) };
        let mut result: Vec<(String, V)> = vec![];
        for (key, value) in def {
            let v = match value.as_str().filter(|s| s.trim().starts_with("@(")) {
                Some(expr) => {
                    let ev = Eval { scope: &scope, res };
                    let prefix = |e: FormulaError| if e.0.starts_with(PASS_THROUGH) { e } else { FormulaError(format!("{stage}.{key}: {}", e.0)) };
                    let tree = parse(&preprocess_expr(expr)).map_err(prefix)?;
                    ev.eval(&tree).await.map_err(prefix)?
                }
                None => V::from_json(value), // static value (e.g. a conversion-factor table)
            };
            result.push((key.clone(), v));
        }
        let dict = V::Dict(result);
        out.insert(stage.to_string(), dict.to_json());
        scope.insert(stage.to_string(), dict);
    }
    Ok(out)
}

/// Stand-in values for every $ARG and $REF (the formula builder's test).
pub struct Dummy {
    pub args: Map<String, Value>,
    pub refs: Map<String, Value>,
}

impl Resolver for Dummy {
    fn arg<'a>(&'a self, key: &'a V) -> BoxFuture<'a, FResult<V>> {
        Box::pin(async move {
            match (key, self.args.get(&key.py_str())) {
                (V::Str(_), Some(v)) => Ok(V::from_json(v)),
                _ => err(format!("no dummy value provided for $ARG('{}')", key.py_str())),
            }
        })
    }
    fn reference<'a>(&'a self, args: Vec<V>) -> BoxFuture<'a, FResult<V>> {
        Box::pin(async move {
            let id = &args[0];
            match (id, self.refs.get(&id.py_str())) {
                (V::Str(_), Some(v)) => Ok(V::from_json(v)),
                _ => err(format!("no dummy value provided for $REF('{}', ...)", id.py_str())),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn run(expr: &str) -> String {
        let d = Dummy { args: json!({"x": 3, "f": 2.5}).as_object().unwrap().clone(), refs: Map::new() };
        let f = json!({"inputs": {"a": format!("@({expr})")}});
        match evaluate_formula(&f, 2026, &d).await {
            Ok(v) => v["inputs"]["a"].to_string(),
            Err(e) => format!("ERR {e}"),
        }
    }

    #[tokio::test]
    async fn python_semantics() {
        assert_eq!(run("7 // 2").await, "3");
        assert_eq!(run("-7 // 2").await, "-4");
        assert_eq!(run("-7 % 3").await, "2");
        assert_eq!(run("7 / 2").await, "3.5");
        assert_eq!(run("-2 ** 2").await, "-4");
        assert_eq!(run("2 ** 3 ** 2").await, "512");
        assert_eq!(run("round(2.5)").await, "2");
        assert_eq!(run("round(2.675, 2)").await, "2.67");
        assert_eq!(run("1 < 2 < 3 and not 0").await, "true");
        assert_eq!(run("sum([0.1] * 10)").await, "1.0");
        assert_eq!(run("avg([1, 2])").await, "1.5");
        assert_eq!(run("len([1..5])").await, "5");
        assert_eq!(run("$ARG('x') * $ARG('f')").await, "7.5");
        assert_eq!(run("system.currentYear").await, "2026");
        assert_eq!(run("1 / 0").await, "ERR inputs.a: could not evaluate: division by zero");
        assert_eq!(run("foo").await, "ERR inputs.a: unknown name 'foo'");
        assert_eq!(run("$ARG('y')").await, "ERR inputs.a: no dummy value provided for $ARG('y')");
        assert_eq!(run("1 +").await, "ERR inputs.a: could not parse expression: invalid syntax");
    }

    // the stages see each other's results; nothing outside the formula language can run
    #[tokio::test]
    async fn stages_and_sandbox() {
        let d = Dummy { args: json!({"x": 5}).as_object().unwrap().clone(), refs: json!({"population": 1000000}).as_object().unwrap().clone() };
        let f = json!({
            "inputs": {"x": "@($ARG('x'))"},
            "lookups": {"pop": "@($REF('population', 'g', 2020))"},
            "finalCalculations": {"rate": "@(inputs.x * 100000 / lookups.pop)"},
        });
        let out = evaluate_formula(&f, 2026, &d).await.unwrap();
        assert_eq!(out["finalCalculations"]["rate"], json!(0.5));
        for bad in ["__import__('os')", "open('x')", "().__class__"] {
            let f = json!({"finalCalculations": {"bad": format!("@({bad})")}});
            assert!(evaluate_formula(&f, 2026, &d).await.is_err(), "{bad} must be refused");
        }
    }
}
