# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Safe CQL2-text filter parser (port of DIX_4 cql_parser.py)
# for the OGC API `filter` parameter: comparisons, AND/OR/NOT, IN, BETWEEN
# and LIKE over a whitelist of logical fields mapped to trusted SQL, with
# every literal bound as a parameter (never interpolated).

import re
from dataclasses import dataclass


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

_OPS = {"<>": "!=", "!=": "!=", "=": "=", "<": "<", "<=": "<=", ">": ">", ">=": ">="}


def tokenize(text: str) -> list[tuple[str, str]]:
    pos, tokens = 0, []
    while pos < len(text):
        m = TOKEN_RE.match(text, pos)
        if not m or m.end() == pos:
            if text[pos:].strip() == "":
                break
            raise CQLError(f"Unexpected token at position {pos}: {text[pos:pos + 20]!r}")
        pos = m.end()
        tokens.append((m.lastgroup, m.group(m.lastgroup)))
    return tokens


@dataclass
class _State:
    tokens: list
    idx: int = 0

    def peek(self):
        return self.tokens[self.idx] if self.idx < len(self.tokens) else (None, None)

    def next(self):
        tok = self.peek()
        self.idx += 1
        return tok

    def is_word(self, word: str) -> bool:
        kind, value = self.peek()
        return kind == "WORD" and value.upper() == word


class _Translator:
    def __init__(self, field_map: dict[str, str]):
        self.field_map = field_map
        self.params: list = []

    def parse(self, text: str) -> str:
        state = _State(tokenize(text))
        sql = self._or(state)
        if state.peek()[0] is not None:
            raise CQLError(f"Unexpected trailing tokens near {state.peek()[1]!r}")
        return sql

    def _or(self, s: _State) -> str:
        left = self._and(s)
        while s.is_word("OR"):
            s.next()
            left = f"({left} OR {self._and(s)})"
        return left

    def _and(self, s: _State) -> str:
        left = self._not(s)
        while s.is_word("AND"):
            s.next()
            left = f"({left} AND {self._not(s)})"
        return left

    def _not(self, s: _State) -> str:
        if s.is_word("NOT"):
            s.next()
            return f"(NOT {self._not(s)})"
        if s.peek()[0] == "LPAREN":
            s.next()
            inner = self._or(s)
            if s.next()[0] != "RPAREN":
                raise CQLError("Expected closing parenthesis")
            return f"({inner})"
        return self._comparison(s)

    def _value(self, s: _State):
        kind, value = s.next()
        if kind == "STRING":
            return value[1:-1].replace("\\'", "'")
        if kind == "NUMBER":
            return float(value) if "." in value else int(value)
        if kind == "WORD" and value.upper() in ("TRUE", "FALSE"):
            return value.upper() == "TRUE"
        raise CQLError(f"Expected literal value, got {value!r}")

    def _comparison(self, s: _State) -> str:
        kind, name = s.next()
        if kind != "WORD":
            raise CQLError(f"Expected field name, got {name!r}")
        if name not in self.field_map:
            raise CQLError(f"Unknown/forbidden field in filter: {name}")
        field = self.field_map[name]
        if s.is_word("BETWEEN"):
            s.next()
            low = self._value(s)
            if not s.is_word("AND"):
                raise CQLError("Expected 'AND' in BETWEEN")
            s.next()
            self.params += [low, self._value(s)]
            return f"({field} BETWEEN %s AND %s)"
        if s.is_word("IN"):
            s.next()
            if s.next()[0] != "LPAREN":
                raise CQLError("Expected '(' after IN")
            values = [self._value(s)]
            while s.peek()[0] == "COMMA":
                s.next()
                values.append(self._value(s))
            if s.next()[0] != "RPAREN":
                raise CQLError("Expected ')' to close IN list")
            self.params += values
            return f"({field} IN ({', '.join(['%s'] * len(values))}))"
        if s.is_word("LIKE"):
            s.next()
            self.params.append(self._value(s))
            return f"({field} LIKE %s)"
        kind, op = s.peek()
        if kind == "OP":
            s.next()
            self.params.append(self._value(s))
            return f"({field} {_OPS[op]} %s)"
        raise CQLError(f"Expected operator after field '{name}', got {op!r}")


def cql_to_sql(text: str, field_map: dict[str, str]) -> tuple[str, list]:
    """CQL2-text filter -> (SQL fragment with %s placeholders, params)."""
    t = _Translator(field_map)
    return t.parse(text), t.params
