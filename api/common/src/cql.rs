// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Safe CQL2-text filter parser (port of DIX_4 cql_parser.py) for the OGC API `filter`
// parameter: comparisons, AND/OR/NOT, IN, BETWEEN and LIKE over a whitelist of logical fields
// mapped to trusted SQL, with every literal bound as a parameter (never interpolated).

use std::collections::HashMap;

use crate::db::P;

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    LParen,
    RParen,
    Comma,
    Str(String),
    Num(String),
    Op(String),
    Word(String),
}

fn show(t: &Option<Tok>) -> String {
    match t {
        None => "None".into(),
        Some(Tok::LParen) => "'('".into(),
        Some(Tok::RParen) => "')'".into(),
        Some(Tok::Comma) => "','".into(),
        Some(Tok::Str(s)) | Some(Tok::Num(s)) | Some(Tok::Op(s)) | Some(Tok::Word(s)) => format!("'{s}'"),
    }
}

fn tokenize(text: &str) -> Result<Vec<Tok>, String> {
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    let mut out = vec![];
    while i < chars.len() {
        while i < chars.len() && chars[i].is_whitespace() {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        let c = chars[i];
        let start = i;
        match c {
            '(' => {
                out.push(Tok::LParen);
                i += 1;
            }
            ')' => {
                out.push(Tok::RParen);
                i += 1;
            }
            ',' => {
                out.push(Tok::Comma);
                i += 1;
            }
            '\'' => {
                i += 1;
                let mut s = String::from("'");
                let mut closed = false;
                while i < chars.len() {
                    if chars[i] == '\\' && i + 1 < chars.len() {
                        s.push(chars[i]);
                        s.push(chars[i + 1]);
                        i += 2;
                        continue;
                    }
                    if chars[i] == '\'' {
                        s.push('\'');
                        i += 1;
                        closed = true;
                        break;
                    }
                    s.push(chars[i]);
                    i += 1;
                }
                if !closed {
                    let rest: String = chars[start..].iter().take(20).collect();
                    return Err(format!("Unexpected token at position {start}: '{rest}'"));
                }
                out.push(Tok::Str(s));
            }
            '<' | '>' | '=' | '!' => {
                let two: String = chars[i..(i + 2).min(chars.len())].iter().collect();
                if ["<=", ">=", "<>", "!="].contains(&two.as_str()) {
                    out.push(Tok::Op(two));
                    i += 2;
                } else if c != '!' {
                    out.push(Tok::Op(c.to_string()));
                    i += 1;
                } else {
                    let rest: String = chars[start..].iter().take(20).collect();
                    return Err(format!("Unexpected token at position {start}: '{rest}'"));
                }
            }
            c if c.is_ascii_digit() || (c == '-' && chars.get(i + 1).is_some_and(|d| d.is_ascii_digit())) => {
                i += 1;
                while i < chars.len() && chars[i].is_ascii_digit() {
                    i += 1;
                }
                if i + 1 < chars.len() && chars[i] == '.' && chars[i + 1].is_ascii_digit() {
                    i += 1;
                    while i < chars.len() && chars[i].is_ascii_digit() {
                        i += 1;
                    }
                }
                out.push(Tok::Num(chars[start..i].iter().collect()));
            }
            c if c.is_ascii_alphabetic() || c == '_' => {
                while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '_' || chars[i] == '.') {
                    i += 1;
                }
                out.push(Tok::Word(chars[start..i].iter().collect()));
            }
            _ => {
                let rest: String = chars[start..].iter().take(20).collect();
                return Err(format!("Unexpected token at position {start}: '{rest}'"));
            }
        }
    }
    Ok(out)
}

struct Parser<'a> {
    toks: Vec<Tok>,
    idx: usize,
    fields: &'a HashMap<String, String>,
    params: Vec<P>,
}

impl Parser<'_> {
    fn peek(&self) -> Option<Tok> {
        self.toks.get(self.idx).cloned()
    }
    fn next(&mut self) -> Option<Tok> {
        let t = self.peek();
        self.idx += 1;
        t
    }
    fn is_word(&self, w: &str) -> bool {
        matches!(self.peek(), Some(Tok::Word(v)) if v.to_uppercase() == w)
    }

    fn or(&mut self) -> Result<String, String> {
        let mut left = self.and()?;
        while self.is_word("OR") {
            self.next();
            left = format!("({left} OR {})", self.and()?);
        }
        Ok(left)
    }

    fn and(&mut self) -> Result<String, String> {
        let mut left = self.not()?;
        while self.is_word("AND") {
            self.next();
            left = format!("({left} AND {})", self.not()?);
        }
        Ok(left)
    }

    fn not(&mut self) -> Result<String, String> {
        if self.is_word("NOT") {
            self.next();
            return Ok(format!("(NOT {})", self.not()?));
        }
        if self.peek() == Some(Tok::LParen) {
            self.next();
            let inner = self.or()?;
            if self.next() != Some(Tok::RParen) {
                return Err("Expected closing parenthesis".into());
            }
            return Ok(format!("({inner})"));
        }
        self.comparison()
    }

    fn value(&mut self) -> Result<P, String> {
        let t = self.next();
        match &t {
            Some(Tok::Str(s)) => Ok(P::Text(s[1..s.len() - 1].replace("\\'", "'"))),
            Some(Tok::Num(n)) if n.contains('.') => Ok(P::Float(n.parse().unwrap_or(0.0))),
            Some(Tok::Num(n)) => Ok(P::Int(n.parse().unwrap_or(0))),
            Some(Tok::Word(w)) if w.to_uppercase() == "TRUE" || w.to_uppercase() == "FALSE" => Ok(P::Bool(w.to_uppercase() == "TRUE")),
            _ => Err(format!("Expected literal value, got {}", show(&t))),
        }
    }

    fn comparison(&mut self) -> Result<String, String> {
        let t = self.next();
        let name = match &t {
            Some(Tok::Word(w)) => w.clone(),
            _ => return Err(format!("Expected field name, got {}", show(&t))),
        };
        let field = self.fields.get(&name).ok_or_else(|| format!("Unknown/forbidden field in filter: {name}"))?.clone();
        if self.is_word("BETWEEN") {
            self.next();
            let low = self.value()?;
            if !self.is_word("AND") {
                return Err("Expected 'AND' in BETWEEN".into());
            }
            self.next();
            let high = self.value()?;
            self.params.push(low);
            self.params.push(high);
            return Ok(format!("({field} BETWEEN %s AND %s)"));
        }
        if self.is_word("IN") {
            self.next();
            if self.next() != Some(Tok::LParen) {
                return Err("Expected '(' after IN".into());
            }
            let mut values = vec![self.value()?];
            while self.peek() == Some(Tok::Comma) {
                self.next();
                values.push(self.value()?);
            }
            if self.next() != Some(Tok::RParen) {
                return Err("Expected ')' to close IN list".into());
            }
            let marks = vec!["%s"; values.len()].join(", ");
            self.params.extend(values);
            return Ok(format!("({field} IN ({marks}))"));
        }
        if self.is_word("LIKE") {
            self.next();
            let v = self.value()?;
            self.params.push(v);
            return Ok(format!("({field} LIKE %s)"));
        }
        let t = self.peek();
        if let Some(Tok::Op(op)) = &t {
            self.next();
            let op = if op == "<>" { "!=" } else { op.as_str() }.to_string();
            let v = self.value()?;
            self.params.push(v);
            return Ok(format!("({field} {op} %s)"));
        }
        let shown = match &t {
            Some(Tok::Str(s)) | Some(Tok::Num(s)) | Some(Tok::Word(s)) => format!("'{s}'"),
            other => show(other),
        };
        Err(format!("Expected operator after field '{name}', got {shown}"))
    }
}

/// CQL2-text filter -> (SQL fragment with %s placeholders, params).
pub fn cql_to_sql(text: &str, fields: &HashMap<String, String>) -> Result<(String, Vec<P>), String> {
    let mut p = Parser { toks: tokenize(text)?, idx: 0, fields, params: vec![] };
    let sql = p.or()?;
    if let Some(t) = p.peek() {
        return Err(format!("Unexpected trailing tokens near {}", show(&Some(t))));
    }
    Ok((sql, p.params))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn translates() {
        let f = HashMap::from([("year".to_string(), "r.year".to_string()), ("name".to_string(), "r.name".to_string())]);
        let (sql, params) = cql_to_sql("year BETWEEN 2000 AND 2010 AND NOT name LIKE 'x%' OR year IN (1,2)", &f).unwrap();
        assert_eq!(sql, "(((r.year BETWEEN %s AND %s) AND (NOT (r.name LIKE %s))) OR (r.year IN (%s, %s)))");
        assert_eq!(params.len(), 5);
        assert!(cql_to_sql("secret = 1", &f).unwrap_err().contains("Unknown/forbidden field"));
    }
}
