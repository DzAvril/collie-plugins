"""Safe zero-eval template interpolation and `when:` expression evaluator."""

from __future__ import annotations

import json
import re
import shlex
from dataclasses import dataclass
from typing import Any, Dict, FrozenSet, List, Mapping, Optional, Sequence, Tuple


class ExpressionError(ValueError):
    """Raised on invalid template or `when:` expression syntax / evaluation."""


class GateChoice(str):
    """Canonical gate choice string that matches either its option `label` or stable `value`."""

    __slots__ = ("aliases", "choice_value")
    aliases: FrozenSet[str]
    choice_value: Optional[str]

    def __new__(cls, label: str, value: Optional[str] = None) -> "GateChoice":
        obj = super().__new__(cls, label)
        clean_val = value.strip() if isinstance(value, str) and value.strip() else None
        vals = {label}
        if clean_val:
            vals.add(clean_val)
        obj.aliases = frozenset(vals)
        obj.choice_value = clean_val
        return obj


def _values_equal(left: Any, right: Any) -> bool:
    if isinstance(left, GateChoice) and isinstance(right, GateChoice):
        return bool(left.aliases & right.aliases)
    if isinstance(left, GateChoice) and isinstance(right, str):
        return right in left.aliases
    if isinstance(right, GateChoice) and isinstance(left, str):
        return left in right.aliases
    return bool(left == right)


def _value_in_container(needle: Any, container: Any) -> bool:
    if isinstance(container, (list, tuple, set)):
        if isinstance(needle, GateChoice):
            return any(_values_equal(needle, item) for item in container)
        return any(_values_equal(item, needle) for item in container)
    if isinstance(container, str):
        if isinstance(needle, GateChoice):
            return any(alias in container for alias in needle.aliases)
        return needle in container
    if isinstance(container, Mapping):
        if isinstance(needle, GateChoice):
            return any(alias in container for alias in needle.aliases)
        return needle in container
    return False


_SENTINEL = object()
_ALLOWED_ROOTS: FrozenSet[str] = frozenset({"inputs", "steps", "run", "workflow"})
_WHEN_OUTPUT_ROOTS: FrozenSet[str] = frozenset({"inputs", "steps", "run", "workflow", "output"})
_TEMPLATE_RE = re.compile(r"\{\{(.*?)\}\}", re.DOTALL)
_PATH_TOKEN_RE = re.compile(
    r"""
    (?P<dot>\.)
    |(?P<lbracket>\[)
    |(?P<rbracket>\])
    |(?P<str>'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")
    |(?P<int>-?\d+)
    |(?P<ident>[A-Za-z_][A-Za-z0-9_-]*)
    |(?P<ws>\s+)
    """,
    re.VERBOSE,
)


def _unescape_string(raw: str) -> str:
    quote = raw[0]
    inner = raw[1:-1]
    out: List[str] = []
    i = 0
    n = len(inner)
    while i < n:
        ch = inner[i]
        if ch == "\\" and i + 1 < n:
            nxt = inner[i + 1]
            mapping = {"n": "\n", "t": "\t", "r": "\r", "\\": "\\", "'": "'", '"': '"'}
            out.append(mapping.get(nxt, nxt))
            i += 2
        else:
            out.append(ch)
            i += 1
    if quote not in ("'", '"'):
        raise ExpressionError(f"非法字符串字面量: {raw}")
    return "".join(out)


def _parse_path(path_expr: str) -> List[Any]:
    """Parse a dot/bracket path like `steps.topo-audit.output['p0_count']`."""
    expr = path_expr.strip()
    if not expr:
        raise ExpressionError("空路径表达式")

    segments: List[Any] = []
    pos = 0
    expect_first = True
    while pos < len(expr):
        m = _PATH_TOKEN_RE.match(expr, pos)
        if not m:
            raise ExpressionError(f"路径语法错误: {expr!r} (位置 {pos})")
        kind = m.lastgroup
        val = m.group()
        pos = m.end()
        if kind == "ws":
            continue
        if expect_first:
            if kind != "ident":
                raise ExpressionError(f"路径必须以标识符开头: {expr!r}")
            if val not in _ALLOWED_ROOTS:
                raise ExpressionError(
                    f"不允许的根上下文 {val!r}，仅允许: {', '.join(sorted(_ALLOWED_ROOTS))}"
                )
            segments.append(val)
            expect_first = False
            continue
        if kind == "dot":
            # Read next segment (allow digits/hyphens/underscores)
            while pos < len(expr) and expr[pos].isspace():
                pos += 1
            m_seg = re.match(r"[A-Za-z0-9_][A-Za-z0-9_-]*", expr[pos:])
            if not m_seg:
                raise ExpressionError(f"点号后缺少属性名: {expr!r}")
            seg = m_seg.group()
            if seg.startswith("__"):
                raise ExpressionError(f"禁止访问双下划线属性: {seg!r}")
            segments.append(seg)
            pos += m_seg.end()
        elif kind == "lbracket":
            while pos < len(expr) and expr[pos].isspace():
                pos += 1
            m_key = _PATH_TOKEN_RE.match(expr, pos)
            if not m_key or m_key.lastgroup not in ("str", "int"):
                raise ExpressionError(f"方括号内必须为字符串或整数索引: {expr!r}")
            if m_key.lastgroup == "str":
                key: Any = _unescape_string(m_key.group())
                if key.startswith("__"):
                    raise ExpressionError(f"禁止访问双下划线键: {key!r}")
            else:
                key = int(m_key.group())
            pos = m_key.end()
            while pos < len(expr) and expr[pos].isspace():
                pos += 1
            if pos >= len(expr) or expr[pos] != "]":
                raise ExpressionError(f"缺少闭合方括号 ']': {expr!r}")
            pos += 1
            segments.append(key)
        else:
            raise ExpressionError(f"路径中出现意外符号 {val!r}: {expr!r}")
    return segments


def resolve_path(context: Mapping[str, Any], path_expr: str) -> Any:
    """Resolve a validated dot/bracket path against a plain dict/list context.

    Returns `_SENTINEL` if any segment is missing.
    """
    segments = _parse_path(path_expr)
    cur: Any = context
    for seg in segments:
        if isinstance(cur, Mapping):
            if seg in cur:
                cur = cur[seg]
            else:
                return _SENTINEL
        elif isinstance(cur, (list, tuple)) and isinstance(seg, int):
            if -len(cur) <= seg < len(cur):
                cur = cur[seg]
            else:
                return _SENTINEL
        else:
            return _SENTINEL
    return cur


# ---------------------------------------------------------------------------
# Safe zero-eval `when:` expression lexer + recursive-descent parser
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class _Token:
    kind: str
    value: Any
    pos: int


_KEYWORDS = {
    "and": ("AND", "and"),
    "or": ("OR", "or"),
    "not": ("NOT", "not"),
    "in": ("IN", "in"),
    "contains": ("CONTAINS", "contains"),
    "true": ("BOOL", True),
    "True": ("BOOL", True),
    "false": ("BOOL", False),
    "False": ("BOOL", False),
    "null": ("NULL", None),
    "None": ("NULL", None),
}


def _strip_when_braces(expr: str) -> str:
    s = expr.strip()
    if s.startswith("{{") and s.endswith("}}"):
        inner = s[2:-2].strip()
        # Only unwrap if there is no intermediate `}}` closing earlier
        if "}}" not in inner and "{{" not in inner:
            return inner
    return s


def _tokenize_when(raw_expr: str) -> List[_Token]:
    expr = _strip_when_braces(raw_expr)
    if not expr:
        raise ExpressionError("`when` 表达式不能为空")

    tokens: List[_Token] = []
    i = 0
    n = len(expr)
    while i < n:
        ch = expr[i]
        if ch.isspace():
            i += 1
            continue

        # Two-char operators
        two = expr[i : i + 2]
        if two in ("==", "!=", "<=", ">="):
            tokens.append(_Token("CMP", two, i))
            i += 2
            continue
        if two == "&&":
            tokens.append(_Token("AND", "&&", i))
            i += 2
            continue
        if two == "||":
            tokens.append(_Token("OR", "||", i))
            i += 2
            continue

        # Single-char operators/punctuation
        if ch in ("<", ">"):
            tokens.append(_Token("CMP", ch, i))
            i += 1
            continue
        if ch == "!":
            tokens.append(_Token("NOT", "!", i))
            i += 1
            continue
        if ch == "(":
            tokens.append(_Token("LPAREN", "(", i))
            i += 1
            continue
        if ch == ")":
            tokens.append(_Token("RPAREN", ")", i))
            i += 1
            continue
        if ch == "[":
            tokens.append(_Token("LBRACKET", "[", i))
            i += 1
            continue
        if ch == "]":
            tokens.append(_Token("RBRACKET", "]", i))
            i += 1
            continue
        if ch == ",":
            tokens.append(_Token("COMMA", ",", i))
            i += 1
            continue
        if ch == ".":
            tokens.append(_Token("DOT", ".", i))
            i += 1
            # Immediately parse path segment (allows hyphens e.g. `topo-audit`)
            while i < n and expr[i].isspace():
                i += 1
            m_seg = re.match(r"[A-Za-z0-9_][A-Za-z0-9_-]*", expr[i:])
            if not m_seg:
                raise ExpressionError(f"点号后缺少属性名 (位置 {i}): {raw_expr!r}")
            seg = m_seg.group()
            if seg.startswith("__"):
                raise ExpressionError(f"禁止访问双下划线属性 {seg!r}")
            tokens.append(_Token("SEG", seg, i))
            i += m_seg.end()
            continue

        # String literal
        if ch in ("'", '"'):
            m_str = re.match(
                r"'(?:\\.|[^'\\])*'" if ch == "'" else r'"(?:\\.|[^"\\])*"',
                expr[i:],
            )
            if not m_str:
                raise ExpressionError(f"未闭合的字符串字面量 (位置 {i}): {raw_expr!r}")
            tokens.append(_Token("STR", _unescape_string(m_str.group()), i))
            i += m_str.end()
            continue

        # Number literal (including optional unary minus when not preceded by value)
        if ch.isdigit() or (
            ch == "-"
            and i + 1 < n
            and expr[i + 1].isdigit()
            and (
                not tokens
                or tokens[-1].kind
                in ("CMP", "AND", "OR", "NOT", "IN", "CONTAINS", "LPAREN", "LBRACKET", "COMMA")
            )
        ):
            m_num = re.match(r"-?\d+(?:\.\d+)?", expr[i:])
            if not m_num:
                raise ExpressionError(f"非法数字字面量 (位置 {i}): {raw_expr!r}")
            raw_num = m_num.group()
            val: Any = float(raw_num) if "." in raw_num else int(raw_num)
            tokens.append(_Token("NUM", val, i))
            i += m_num.end()
            continue

        # Identifier or keyword
        if ch.isalpha() or ch == "_":
            m_id = re.match(r"[A-Za-z_][A-Za-z0-9_]*", expr[i:])
            assert m_id is not None
            word = m_id.group()
            if word in _KEYWORDS:
                k, v = _KEYWORDS[word]
                tokens.append(_Token(k, v, i))
            else:
                tokens.append(_Token("IDENT", word, i))
            i += m_id.end()
            continue

        raise ExpressionError(f"表达式含不支持的字符 {ch!r} (位置 {i}): {raw_expr!r}")

    tokens.append(_Token("EOF", None, n))
    return tokens


def _is_truthy(val: Any) -> bool:
    return False if val is _SENTINEL else bool(val)


@dataclass(frozen=True)
class _DryPathRef:
    segments: Tuple[Any, ...]


class _WhenParser:
    """Recursive-descent parser + evaluator for safe `when:` expressions.

    Grammar:
        expr       := or_expr EOF
        or_expr    := and_expr ( ('or' | '||') and_expr )*
        and_expr   := not_expr ( ('and' | '&&') not_expr )*
        not_expr   := ('not' | '!') not_expr | comparison
        comparison := primary ( comp_op primary )?
        comp_op    := '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in' | 'not' 'in' | 'contains'
        primary    := literal | list_lit | path_ref | '(' or_expr ')'
    """

    def __init__(
        self,
        tokens: Sequence[_Token],
        context: Optional[Mapping[str, Any]],
        dry_run: bool = False,
        refs_out: Optional[List[List[Any]]] = None,
        choice_checks_out: Optional[List[Tuple[str, str, str]]] = None,
        allowed_roots: FrozenSet[str] = _ALLOWED_ROOTS,
        strict_gate_reqs: bool = False,
    ):
        self.tokens = tokens
        self.pos = 0
        self.context = context or {}
        self.dry_run = dry_run
        self.refs_out = refs_out
        self.choice_checks_out = choice_checks_out
        self.allowed_roots = allowed_roots
        self.strict_gate_reqs = strict_gate_reqs

    def _peek(self, offset: int = 0) -> _Token:
        idx = self.pos + offset
        if idx >= len(self.tokens):
            return self.tokens[-1]
        return self.tokens[idx]

    def _consume(self, expected_kind: Optional[str] = None) -> _Token:
        tok = self._peek()
        if expected_kind is not None and tok.kind != expected_kind:
            raise ExpressionError(
                f"语法错误：期望 {expected_kind}，实际遇到 {tok.kind} ({tok.value!r}) 位置 {tok.pos}"
            )
        self.pos += 1
        return tok

    def parse(self) -> Any:
        val = self._parse_or()
        if self._peek().kind != "EOF":
            tok = self._peek()
            raise ExpressionError(f"表达式末尾有多余符号 {tok.value!r} (位置 {tok.pos})")
        return val

    @staticmethod
    def _merge_or_reqs(
        left: Dict[str, FrozenSet[str]], right: Dict[str, FrozenSet[str]]
    ) -> Dict[str, FrozenSet[str]]:
        out: Dict[str, FrozenSet[str]] = {}
        for gid in left.keys() & right.keys():
            out[gid] = left[gid] | right[gid]
        return out

    @staticmethod
    def _merge_and_reqs(
        left: Dict[str, FrozenSet[str]], right: Dict[str, FrozenSet[str]]
    ) -> Dict[str, FrozenSet[str]]:
        out: Dict[str, FrozenSet[str]] = dict(left)
        for gid, vals in right.items():
            if gid in out:
                out[gid] = out[gid] & vals
            else:
                out[gid] = vals
        return out

    @staticmethod
    def _gate_choice_ref_step_id(val: Any) -> Optional[str]:
        if not isinstance(val, _DryPathRef):
            return None
        segs = val.segments
        if len(segs) == 3 and segs[0] == "steps" and segs[2] in ("choice", "choice_value"):
            return str(segs[1])
        if (
            len(segs) == 4
            and segs[0] == "steps"
            and segs[2] == "output"
            and segs[3] in ("choice", "choice_value")
        ):
            return str(segs[1])
        return None

    def _parse_or(self) -> Any:
        left = self._parse_and()
        if self.strict_gate_reqs and not isinstance(left, dict):
            left = {}
        while self._peek().kind == "OR":
            self._consume("OR")
            right = self._parse_and()
            if self.strict_gate_reqs:
                if not isinstance(right, dict):
                    right = {}
                left = self._merge_or_reqs(left, right)
            elif not self.dry_run:
                left = _is_truthy(left) or _is_truthy(right)
        return left

    def _parse_and(self) -> Any:
        left = self._parse_not()
        if self.strict_gate_reqs and not isinstance(left, dict):
            left = {}
        while self._peek().kind == "AND":
            self._consume("AND")
            right = self._parse_not()
            if self.strict_gate_reqs:
                if not isinstance(right, dict):
                    right = {}
                left = self._merge_and_reqs(left, right)
            elif not self.dry_run:
                left = _is_truthy(left) and _is_truthy(right)
        return left

    def _parse_not(self) -> Any:
        if self._peek().kind == "NOT":
            self._consume("NOT")
            val = self._parse_not()
            if self.strict_gate_reqs:
                return {}
            return False if self.dry_run else (not _is_truthy(val))
        return self._parse_comparison()

    def _parse_comparison(self) -> Any:
        left = self._parse_primary()
        tok = self._peek()
        op: Optional[str] = None
        if tok.kind == "CMP":
            op = self._consume("CMP").value
        elif tok.kind == "IN":
            self._consume("IN")
            op = "in"
        elif tok.kind == "CONTAINS":
            self._consume("CONTAINS")
            op = "contains"
        elif tok.kind == "NOT" and self._peek(1).kind == "IN":
            self._consume("NOT")
            self._consume("IN")
            op = "not in"

        if op is None:
            return left

        right = self._parse_primary()
        if self.dry_run:
            if self.choice_checks_out is not None:
                self._record_choice_checks(op, left, right)
            if self.strict_gate_reqs:
                gid_l = self._gate_choice_ref_step_id(left)
                gid_r = self._gate_choice_ref_step_id(right)
                if gid_l is not None:
                    if op == "==" and isinstance(right, str):
                        return {gid_l: frozenset({right})}
                    if op == "in" and isinstance(right, list) and right and all(isinstance(x, str) for x in right):
                        return {gid_l: frozenset(right)}
                elif gid_r is not None:
                    if op == "==" and isinstance(left, str):
                        return {gid_r: frozenset({left})}
                return {}
            return True
        return self._apply_cmp(op, left, right)

    def _record_choice_checks(self, op: str, left: Any, right: Any) -> None:
        assert self.choice_checks_out is not None
        if (
            isinstance(left, _DryPathRef)
            and len(left.segments) == 3
            and left.segments[0] == "steps"
            and left.segments[2] == "choice"
        ):
            sid = str(left.segments[1])
            if op in ("==", "!=") and isinstance(right, str):
                self.choice_checks_out.append((sid, op, right))
            elif op in ("in", "not in") and isinstance(right, list):
                for item in right:
                    if isinstance(item, str):
                        self.choice_checks_out.append((sid, op, item))
        elif (
            isinstance(right, _DryPathRef)
            and len(right.segments) == 3
            and right.segments[0] == "steps"
            and right.segments[2] == "choice"
        ):
            sid = str(right.segments[1])
            if op in ("==", "!=") and isinstance(left, str):
                self.choice_checks_out.append((sid, op, left))

    @staticmethod
    def _apply_cmp(op: str, left: Any, right: Any) -> bool:
        if left is _SENTINEL or right is _SENTINEL:
            if op == "==":
                return (left is _SENTINEL and right is None) or (left is None and right is _SENTINEL)
            # Missing paths must never evaluate to True on !=, not in, ordering, or contains
            return False
        if op == "==":
            return _values_equal(left, right)
        if op == "!=":
            return not _values_equal(left, right)
        if op in ("<", "<=", ">", ">="):
            if left is None or right is None:
                return False
            try:
                if op == "<":
                    return bool(left < right)
                if op == "<=":
                    return bool(left <= right)
                if op == ">":
                    return bool(left > right)
                return bool(left >= right)
            except TypeError:
                return False
        if op == "in":
            if isinstance(right, (list, tuple, set, str, Mapping)):
                try:
                    return _value_in_container(left, right)
                except TypeError:
                    return False
            return False
        if op == "not in":
            if isinstance(right, (list, tuple, set, str, Mapping)):
                try:
                    return not _value_in_container(left, right)
                except TypeError:
                    return True
            return True
        if op == "contains":
            if isinstance(left, (list, tuple, set, str, Mapping)):
                try:
                    return _value_in_container(right, left)
                except TypeError:
                    return False
            return False
        raise ExpressionError(f"不支持的比较运算符: {op}")

    def _parse_primary(self) -> Any:
        tok = self._peek()
        if tok.kind in ("STR", "NUM", "BOOL", "NULL"):
            self._consume()
            return tok.value
        if tok.kind == "LPAREN":
            self._consume("LPAREN")
            val = self._parse_or()
            self._consume("RPAREN")
            return val
        if tok.kind == "LBRACKET":
            return self._parse_list()
        if tok.kind == "IDENT":
            return self._parse_path_ref()
        raise ExpressionError(f"意外的表达式符号 {tok.kind} ({tok.value!r}) 位置 {tok.pos}")

    def _parse_list(self) -> List[Any]:
        self._consume("LBRACKET")
        items: List[Any] = []
        if self._peek().kind != "RBRACKET":
            items.append(self._parse_or())
            while self._peek().kind == "COMMA":
                self._consume("COMMA")
                if self._peek().kind == "RBRACKET":
                    break
                items.append(self._parse_or())
        self._consume("RBRACKET")
        return items

    def _parse_path_ref(self) -> Any:
        root_tok = self._consume("IDENT")
        root = root_tok.value
        if root not in self.allowed_roots:
            raise ExpressionError(
                f"表达式中不允许访问 {root!r}，仅允许根对象: {', '.join(sorted(self.allowed_roots))}"
            )
        segments: List[Any] = [root]
        while True:
            nxt = self._peek()
            if nxt.kind == "DOT":
                self._consume("DOT")
                seg_tok = self._consume("SEG")
                segments.append(seg_tok.value)
            elif nxt.kind == "LBRACKET":
                self._consume("LBRACKET")
                idx_tok = self._peek()
                if idx_tok.kind == "STR":
                    key: Any = self._consume("STR").value
                    if key.startswith("__"):
                        raise ExpressionError(f"禁止访问双下划线键 {key!r}")
                elif idx_tok.kind == "NUM" and isinstance(idx_tok.value, int):
                    key = self._consume("NUM").value
                else:
                    raise ExpressionError(f"索引必须为字符串或整数 (位置 {idx_tok.pos})")
                self._consume("RBRACKET")
                segments.append(key)
            else:
                break

        if self.refs_out is not None:
            self.refs_out.append(list(segments))

        if self.dry_run:
            return _DryPathRef(tuple(segments))

        cur: Any = self.context
        for seg in segments:
            if isinstance(cur, Mapping) and seg in cur:
                cur = cur[seg]
            elif isinstance(cur, (list, tuple)) and isinstance(seg, int) and -len(cur) <= seg < len(cur):
                cur = cur[seg]
            else:
                return _SENTINEL
        return cur


def validate_when_syntax(expr: str, *, allow_output: bool = False) -> None:
    """Validate `when:` expression syntax without executing against live data."""
    tokens = _tokenize_when(expr)
    roots = _WHEN_OUTPUT_ROOTS if allow_output else _ALLOWED_ROOTS
    _WhenParser(tokens, context=None, dry_run=True, allowed_roots=roots).parse()


def extract_when_refs(expr: str, *, allow_output: bool = False) -> List[List[Any]]:
    """Validate `when:` expression syntax and return all referenced path segments."""
    refs, _ = extract_when_info(expr, allow_output=allow_output)
    return refs


def extract_when_choice_checks(expr: str, *, allow_output: bool = False) -> List[Tuple[str, str, str]]:
    """Return `(gate_step_id, op, literal_choice)` comparisons against `steps.<id>.choice`."""
    _, checks = extract_when_info(expr, allow_output=allow_output)
    return checks


def extract_when_info(
    expr: str, *, allow_output: bool = False
) -> Tuple[List[List[Any]], List[Tuple[str, str, str]]]:
    """Validate `when:` syntax and return `(referenced_paths, gate_choice_comparisons)`."""
    tokens = _tokenize_when(expr)
    refs: List[List[Any]] = []
    choice_checks: List[Tuple[str, str, str]] = []
    roots = _WHEN_OUTPUT_ROOTS if allow_output else _ALLOWED_ROOTS
    _WhenParser(
        tokens,
        context=None,
        dry_run=True,
        refs_out=refs,
        choice_checks_out=choice_checks,
        allowed_roots=roots,
    ).parse()
    return refs, choice_checks


def extract_strict_gate_choice_requirements(expr: str) -> Dict[str, FrozenSet[str]]:
    """Return `{gate_step_id: frozenset(allowed_choices)}` guaranteed to hold whenever `expr` is truthy.

    Only non-bypassable positive equality/membership checks (`==` / `in`) on
    `steps.<gate>.choice`, `steps.<gate>.choice_value`, `steps.<gate>.output.choice`, or
    `steps.<gate>.output.choice_value` are included. Any check inside `not`, `!=`, `not in`,
    or an `or` branch whose sibling does not also require the same gate is excluded.
    """
    tokens = _tokenize_when(expr)
    res = _WhenParser(
        tokens,
        context=None,
        dry_run=True,
        allowed_roots=_ALLOWED_ROOTS,
        strict_gate_reqs=True,
    ).parse()
    if not isinstance(res, dict):
        return {}
    return {gid: vals for gid, vals in res.items() if vals}


def eval_when(expr: str, context: Mapping[str, Any], *, allow_output: bool = False) -> bool:
    """Evaluate a safe `when:` expression against workflow context."""
    tokens = _tokenize_when(expr)
    roots = _WHEN_OUTPUT_ROOTS if allow_output else _ALLOWED_ROOTS
    result = _WhenParser(tokens, context=context, dry_run=False, allowed_roots=roots).parse()
    return _is_truthy(result)


# ---------------------------------------------------------------------------
# Template rendering: `{{ path | filter }}`
# ---------------------------------------------------------------------------


def _split_template_filters(raw_inner: str) -> Tuple[str, List[str]]:
    """Split `path | default('x') | json` outside quotes/brackets."""
    parts: List[str] = []
    buf: List[str] = []
    quote: Optional[str] = None
    depth = 0
    i = 0
    while i < len(raw_inner):
        ch = raw_inner[i]
        if quote:
            buf.append(ch)
            if ch == "\\" and i + 1 < len(raw_inner):
                i += 1
                buf.append(raw_inner[i])
            elif ch == quote:
                quote = None
        else:
            if ch in ("'", '"'):
                quote = ch
                buf.append(ch)
            elif ch in ("(", "["):
                depth += 1
                buf.append(ch)
            elif ch in (")", "]"):
                depth = max(0, depth - 1)
                buf.append(ch)
            elif ch == "|" and depth == 0:
                parts.append("".join(buf).strip())
                buf = []
            else:
                buf.append(ch)
        i += 1
    parts.append("".join(buf).strip())
    return parts[0], [p for p in parts[1:] if p]


def _parse_default_arg(filter_str: str) -> Any:
    m = re.fullmatch(r"default\s*\((.*)\)", filter_str, re.DOTALL)
    if not m:
        raise ExpressionError(f"不支持的模板过滤器: {filter_str!r}")
    arg = m.group(1).strip()
    if not arg:
        return ""
    tokens = _tokenize_when(arg)
    if len(tokens) == 2 and tokens[0].kind in ("STR", "NUM", "BOOL", "NULL"):
        return tokens[0].value
    raise ExpressionError(f"default() 参数必须为简单字面量: {filter_str!r}")


def _validate_filter(filter_str: str) -> None:
    if filter_str in ("json", "shell_quote"):
        return
    if filter_str.startswith("default"):
        _parse_default_arg(filter_str)
        return
    raise ExpressionError(f"不支持的模板过滤器: {filter_str!r}")


_RAW_TAG_RE = re.compile(r"\{%\s*(raw|endraw)\s*%\}")
_FOREIGN_TEMPLATE_RE = re.compile(
    r"^(?:-\s+)?(?:\.|\$|(?:range|end|else|if|with|define|template|block|printf|index|len|json)(?:\s|$))"
)


def _is_foreign_template(stripped_inner: str) -> bool:
    """Return True for non-Collie Go/Docker/Helm template tokens like `{{.Names}}` or `{{range .items}}`."""
    return bool(_FOREIGN_TEMPLATE_RE.match(stripped_inner))


def _find_template_close(text: str, start_idx: int) -> int:
    """Find the matching `}}` for a `{{` starting at `start_idx`, respecting quoted strings."""
    i = start_idx + 2
    n = len(text)
    quote: Optional[str] = None
    while i < n:
        ch = text[i]
        if quote:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch in ("'", '"'):
            quote = ch
            i += 1
            continue
        if ch == "{" and i + 1 < n and text[i + 1] == "{":
            raise ExpressionError(f"模板存在未闭合的 '{{{{' (位置 {start_idx})")
        if ch == "}" and i + 1 < n and text[i + 1] == "}":
            return i
        i += 1
    raise ExpressionError(f"模板存在未闭合的 '{{{{' (位置 {start_idx})")


def _scan_template(text: str) -> List[Tuple[str, str]]:
    """Tokenize template into `('literal', str)` and `('expr', inner)` segments.

    Supports `{% raw %}...{% endraw %}` escape blocks, preserves literal JSON `}}`
    and non-Collie Go/Docker templates (`{{.Names}}`), and catches unclosed or empty
    Collie `{{ ... }}` expressions.
    """
    segments: List[Tuple[str, str]] = []
    pos = 0
    n = len(text)

    while pos < n:
        raw_match = _RAW_TAG_RE.search(text, pos)
        open_idx = text.find("{{", pos)

        next_raw = raw_match.start() if raw_match else -1
        if next_raw != -1 and (open_idx == -1 or next_raw < open_idx):
            assert raw_match is not None
            if next_raw > pos:
                segments.append(("literal", text[pos:next_raw]))
            tag_kind = raw_match.group(1)
            if tag_kind == "endraw":
                raise ExpressionError(f"模板包含多余的 '{{% endraw %}}' 标记 (位置 {next_raw})")
            end_pos = raw_match.end()
            close_match = _RAW_TAG_RE.search(text, end_pos)
            while close_match is not None and close_match.group(1) != "endraw":
                close_match = _RAW_TAG_RE.search(text, close_match.end())
            if close_match is None:
                raise ExpressionError(f"模板包含未闭合的 '{{% raw %}}' 块 (位置 {next_raw})")
            segments.append(("literal", text[end_pos : close_match.start()]))
            pos = close_match.end()
            continue

        if open_idx == -1:
            segments.append(("literal", text[pos:]))
            break

        if open_idx > pos:
            segments.append(("literal", text[pos:open_idx]))

        close_idx = _find_template_close(text, open_idx)
        inner = text[open_idx + 2 : close_idx]
        stripped = inner.strip()
        if not stripped:
            raise ExpressionError("模板包含空的 '{{}}' 占位符")

        if _is_foreign_template(stripped):
            segments.append(("literal", text[open_idx : close_idx + 2]))
        else:
            segments.append(("expr", stripped))
        pos = close_idx + 2

    return segments


def validate_template_syntax(text: str) -> None:
    """Validate all `{{ ... }}` placeholders in a template string."""
    extract_template_refs(text)


def extract_template_refs(text: str) -> List[List[Any]]:
    """Validate all `{{ ... }}` placeholders and return referenced path segments."""
    refs: List[List[Any]] = []
    for kind, content in _scan_template(text):
        if kind != "expr":
            continue
        path_part, filters = _split_template_filters(content)
        refs.append(_parse_path(path_part))
        for flt in filters:
            _validate_filter(flt)
    return refs


def _format_value(val: Any) -> str:
    if val is None:
        return ""
    if isinstance(val, bool):
        return "true" if val else "false"
    if isinstance(val, (dict, list)):
        return json.dumps(val, ensure_ascii=False)
    return str(val)


def render_template(text: str, context: Mapping[str, Any], *, strict: bool = False) -> str:
    """Render `{{ ... }}` placeholders safely without eval."""
    out: List[str] = []
    for kind, content in _scan_template(text):
        if kind == "literal":
            out.append(content)
            continue
        path_part, filters = _split_template_filters(content)
        val = resolve_path(context, path_part)
        has_default = False
        force_json = False
        use_shell_quote = False
        default_val: Any = None
        for flt in filters:
            if flt == "json":
                force_json = True
            elif flt == "shell_quote":
                use_shell_quote = True
            elif flt.startswith("default"):
                has_default = True
                default_val = _parse_default_arg(flt)
            else:
                raise ExpressionError(f"不支持的模板过滤器: {flt!r}")

        if val is _SENTINEL or val is None:
            if has_default:
                val = default_val
            elif strict:
                raise ExpressionError(f"模板变量未解析: {path_part}")
            else:
                out.append(shlex.quote("") if use_shell_quote else "")
                continue

        rendered = json.dumps(val, ensure_ascii=False) if force_json else _format_value(val)
        if use_shell_quote:
            rendered = shlex.quote(rendered)
        out.append(rendered)

    return "".join(out)
