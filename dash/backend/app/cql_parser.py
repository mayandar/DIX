"""
Minimal, safe CQL (CQL2 text-like) filter parser.

Supports:
  field op value           op: = != <> < <= > >= LIKE
  field IN (v1, v2, ...)
  field BETWEEN v1 AND v2
  expr AND expr
  expr OR expr
  NOT expr
  ( expr )

Only a whitelisted set of "logical fields" (mapped to real SQL columns/
expressions) can be referenced, and all literal values are bound as
parameters -- never string-interpolated -- so this is safe against
SQL injection despite parsing free-text filters.
"""
import re
from dataclasses import dataclass, field


class CQLError(ValueError):
    pass


TOKEN_RE = re.compile(r"""
    \s*(?:
        (?P<LPAREN>\()|
        (?P<RPAREN>\))|
        (?P<COMMA>,)|
        (?P<STRING>'(?:[^'\\]|\\.)*')|
        (?P<NUMBER>-?\d+(?:\.\d+)?)|
        (?P<OP><=|>=|<>|!=|=|<|>)|
        (?P<WORD>[A-Za-z_][A-Za-z0-9_\.]*)
    )
""", re.VERBOSE)


def tokenize(text: str):
    pos = 0
    tokens = []
    while pos < len(text):
        m = TOKEN_RE.match(text, pos)
        if not m or m.end() == pos:
            if text[pos:].strip() == "":
                break
            raise CQLError(f"Unexpected token at position {pos}: {text[pos:pos+20]!r}")
        pos = m.end()
        kind = m.lastgroup
        value = m.group(kind)
        tokens.append((kind, value))
    return tokens


@dataclass
class ParserState:
    tokens: list
    idx: int = 0

    def peek(self):
        return self.tokens[self.idx] if self.idx < len(self.tokens) else (None, None)

    def next(self):
        tok = self.peek()
        self.idx += 1
        return tok

    def expect_word(self, word):
        kind, value = self.next()
        if kind != "WORD" or value.upper() != word:
            raise CQLError(f"Expected '{word}', got {value!r}")


class CQLToSQL:
    """
    field_map: dict logical_field -> real SQL expression (must be trusted,
    not user supplied)
    """

    def __init__(self, field_map: dict):
        self.field_map = field_map
        self.params = []

    def parse(self, text: str) -> str:
        self.params = []
        tokens = tokenize(text)
        state = ParserState(tokens)
        sql = self._parse_or(state)
        if state.peek()[0] is not None:
            raise CQLError(f"Unexpected trailing tokens near {state.peek()}")
        return sql

    def _parse_or(self, state: ParserState) -> str:
        left = self._parse_and(state)
        while True:
            kind, value = state.peek()
            if kind == "WORD" and value.upper() == "OR":
                state.next()
                right = self._parse_and(state)
                left = f"({left} OR {right})"
            else:
                break
        return left

    def _parse_and(self, state: ParserState) -> str:
        left = self._parse_not(state)
        while True:
            kind, value = state.peek()
            if kind == "WORD" and value.upper() == "AND":
                state.next()
                right = self._parse_not(state)
                left = f"({left} AND {right})"
            else:
                break
        return left

    def _parse_not(self, state: ParserState) -> str:
        kind, value = state.peek()
        if kind == "WORD" and value.upper() == "NOT":
            state.next()
            inner = self._parse_not(state)
            return f"(NOT {inner})"
        return self._parse_primary(state)

    def _parse_primary(self, state: ParserState) -> str:
        kind, value = state.peek()
        if kind == "LPAREN":
            state.next()
            inner = self._parse_or(state)
            kind2, _ = state.next()
            if kind2 != "RPAREN":
                raise CQLError("Expected closing parenthesis")
            return f"({inner})"
        return self._parse_comparison(state)

    def _resolve_field(self, name: str) -> str:
        if name not in self.field_map:
            raise CQLError(f"Unknown/forbidden field in filter: {name}")
        return self.field_map[name]

    def _parse_value(self, state: ParserState):
        kind, value = state.next()
        if kind == "STRING":
            return value[1:-1].replace("\\'", "'")
        if kind == "NUMBER":
            return float(value) if "." in value else int(value)
        if kind == "WORD" and value.upper() in ("TRUE", "FALSE"):
            return value.upper() == "TRUE"
        raise CQLError(f"Expected literal value, got {value!r}")

    def _parse_comparison(self, state: ParserState) -> str:
        kind, name = state.next()
        if kind != "WORD":
            raise CQLError(f"Expected field name, got {name!r}")
        field_sql = self._resolve_field(name)

        kind2, val2 = state.peek()

        # BETWEEN
        if kind2 == "WORD" and val2.upper() == "BETWEEN":
            state.next()
            low = self._parse_value(state)
            self.params.append(low)
            state.expect_word("AND")
            high = self._parse_value(state)
            self.params.append(high)
            return f"({field_sql} BETWEEN %s AND %s)"

        # IN (...)
        if kind2 == "WORD" and val2.upper() == "IN":
            state.next()
            kind3, _ = state.next()
            if kind3 != "LPAREN":
                raise CQLError("Expected '(' after IN")
            values = []
            while True:
                v = self._parse_value(state)
                values.append(v)
                k, _ = state.peek()
                if k == "COMMA":
                    state.next()
                    continue
                break
            k, _ = state.next()
            if k != "RPAREN":
                raise CQLError("Expected ')' to close IN list")
            self.params.extend(values)
            placeholders = ", ".join(["%s"] * len(values))
            return f"({field_sql} IN ({placeholders}))"

        # LIKE
        if kind2 == "WORD" and val2.upper() == "LIKE":
            state.next()
            v = self._parse_value(state)
            self.params.append(v)
            return f"({field_sql} LIKE %s)"

        # standard operators
        if kind2 == "OP":
            state.next()
            op_map = {"<>": "!=", "!=": "!=", "=": "=", "<": "<", "<=": "<=", ">": ">", ">=": ">="}
            sql_op = op_map[val2]
            v = self._parse_value(state)
            self.params.append(v)
            return f"({field_sql} {sql_op} %s)"

        raise CQLError(f"Expected operator after field '{name}', got {val2!r}")


def cql_to_sql(text: str, field_map: dict):
    """
    Returns (sql_fragment, params_list)
    """
    parser = CQLToSQL(field_map)
    sql = parser.parse(text)
    return sql, parser.params