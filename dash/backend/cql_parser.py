import re
from typing import Tuple, List, Any

# Whitelist of filterable columns exposed to CQL, mapped to actual SQL expressions
ALLOWED_FIELDS = {
    "sector": "s.name",
    "sector_id": "s.id",
    "asset": "a.name",
    "asset_id": "a.id",
    "hips_code": "hh.code",
    "hips_name": "hh.fullname",
    "geo_id": "g.geogra_id",
    "geo_name": "gg.diname",
    "total": "d.total",
    "damaged": "d.damaged",
    "destroyed": "d.destroyed",
    "economic": "d.economic",
    "duration": "r.duration",
    "reg_id": "r.reg_id",
    "status": "r.status",
    "datetime": "make_date(r.year, CASE WHEN r.month=0 THEN 6 ELSE r.month END, CASE WHEN r.day=0 THEN 15 ELSE r.day END)",
}

TOKEN_REGEX = re.compile(r"""
    \s*(?:
    (?P<STRING>'[^']*')
  | (?P<NUMBER>-?\d+(?:\.\d+)?)
  | (?P<AND>\bAND\b)
  | (?P<OR>\bOR\b)
  | (?P<NOT>\bNOT\b)
  | (?P<BETWEEN>\bBETWEEN\b)
  | (?P<IN>\bIN\b)
  | (?P<LIKE>\bLIKE\b)
  | (?P<LPAREN>\()
  | (?P<RPAREN>\))
  | (?P<COMMA>,)
  | (?P<OP><=|>=|<>|!=|=|<|>)
  | (?P<IDENT>[A-Za-z_][A-Za-z0-9_]*)
    )
""", re.IGNORECASE | re.VERBOSE)


class CQLParseError(Exception):
    pass


def tokenize(cql: str) -> List[Tuple[str, str]]:
    tokens = []
    pos = 0
    while pos < len(cql):
        m = TOKEN_REGEX.match(cql, pos)
        if not m or m.end() == pos:
            if cql[pos:].strip() == "":
                break
            raise CQLParseError(f"Unexpected token at position {pos}: '{cql[pos:pos+20]}'")
        pos = m.end()
        kind = m.lastgroup
        value = m.group(kind)
        if kind is None:
            continue
        tokens.append((kind, value))
    return tokens


class CQLParser:
    """
    Recursive-descent parser producing (sql_fragment, params) tuple.
    Grammar:
        expr    := term (AND|OR term)*
        term    := NOT? primary
        primary := LPAREN expr RPAREN
                 | IDENT OP value
                 | IDENT BETWEEN value AND value
                 | IDENT IN LPAREN value (COMMA value)* RPAREN
                 | IDENT LIKE STRING
    """

    def __init__(self, tokens: List[Tuple[str, str]]):
        self.tokens = tokens
        self.pos = 0
        self.params: List[Any] = []

    def peek(self):
        return self.tokens[self.pos] if self.pos < len(self.tokens) else (None, None)

    def advance(self):
        tok = self.peek()
        self.pos += 1
        return tok

    def expect(self, kind):
        tok = self.advance()
        if tok[0] != kind:
            raise CQLParseError(f"Expected {kind} but got {tok}")
        return tok

    def parse(self):
        sql = self.parse_expr()
        if self.pos != len(self.tokens):
            raise CQLParseError("Unexpected trailing tokens in CQL filter")
        return sql, self.params

    def parse_expr(self):
        left = self.parse_term()
        while self.peek()[0] in ("AND", "OR"):
            op = self.advance()[0]
            right = self.parse_term()
            left = f"({left} {op} {right})"
        return left

    def parse_term(self):
        if self.peek()[0] == "NOT":
            self.advance()
            inner = self.parse_primary()
            return f"NOT ({inner})"
        return self.parse_primary()

    def parse_primary(self):
        kind, val = self.peek()
        if kind == "LPAREN":
            self.advance()
            expr = self.parse_expr()
            self.expect("RPAREN")
            return f"({expr})"
        if kind == "IDENT":
            field = self.advance()[1].lower()
            if field not in ALLOWED_FIELDS:
                raise CQLParseError(f"Field '{field}' is not filterable")
            col = ALLOWED_FIELDS[field]

            nxt_kind = self.peek()[0]
            if nxt_kind == "BETWEEN":
                self.advance()
                v1 = self.parse_value()
                self.expect("AND")
                v2 = self.parse_value()
                self.params.extend([v1, v2])
                return f"{col} BETWEEN %s AND %s"
            if nxt_kind == "IN":
                self.advance()
                self.expect("LPAREN")
                values = [self.parse_value()]
                while self.peek()[0] == "COMMA":
                    self.advance()
                    values.append(self.parse_value())
                self.expect("RPAREN")
                self.params.extend(values)
                placeholders = ", ".join(["%s"] * len(values))
                return f"{col} IN ({placeholders})"
            if nxt_kind == "LIKE":
                self.advance()
                v = self.parse_value()
                self.params.append(v)
                return f"{col} LIKE %s"
            if nxt_kind == "OP":
                op = self.advance()[1]
                if op == "!=":
                    op = "<>"
                v = self.parse_value()
                self.params.append(v)
                return f"{col} {op} %s"
            raise CQLParseError(f"Expected operator after field '{field}'")
        raise CQLParseError(f"Unexpected token {kind} in CQL expression")

    def parse_value(self):
        kind, val = self.advance()
        if kind == "STRING":
            return val[1:-1]
        if kind == "NUMBER":
            return float(val) if "." in val else int(val)
        if kind == "IDENT":
            # allow bare words as strings (e.g. true/false or unquoted codes)
            return val
        raise CQLParseError(f"Expected value but got {kind}")


def parse_cql(cql: str) -> Tuple[str, List[Any]]:
    """Parses a CQL2-text filter string into a SQL WHERE fragment + params list."""
    if not cql or not cql.strip():
        return "", []
    tokens = tokenize(cql)
    parser = CQLParser(tokens)
    return parser.parse()