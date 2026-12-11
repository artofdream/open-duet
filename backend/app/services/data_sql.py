"""Single-statement SQL tokenization, statement gating, and read-only AST checks for DuckDB."""

import json
import re
from dataclasses import dataclass
from typing import Any

from app.services.data_types import DATA_RESULTS_SCHEMA, DataFailure

_REPARSED_SPACES = re.compile(r"[\u00a0\u2000-\u200b\u202f\u205f\u2060\u3000\ufeff]")
_STRING_CONTINUES = re.compile(r"[ \t\f]*(?:--[^\n\r]*)?[\n\r](?:[ \t\n\r\f]|--[^\n\r]*[\n\r])*'")
_DOLLAR_DELIM = re.compile(r"\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$")
_IDENT_PART_RE = re.compile(r"^([^\W\d_]|_)[\w$]*", re.UNICODE)
_PLAIN_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")

READ_VERBS = frozenset(
    {"SELECT", "WITH", "FROM", "PIVOT", "UNPIVOT", "VALUES", "SUMMARIZE", "DESCRIBE", "EXPLAIN", "SHOW"}
)
MATERIALISABLE_VERBS = frozenset({"SELECT", "WITH", "FROM", "PIVOT", "UNPIVOT", "VALUES"})

PURE_TABLE_FUNCTIONS = frozenset({"range", "generate_series", "unnest"})
SETTINGS_FUNCTIONS = frozenset({"current_setting", "write_log", "nextval", "setseed", "getvariable"})
READABLE_SCHEMAS = frozenset({"main", DATA_RESULTS_SCHEMA})
SAFE_TABLE_REFS = frozenset(
    {"BASE_TABLE", "SUBQUERY", "JOIN", "EXPRESSION_LIST", "TABLE_FUNCTION", "EMPTY", "EMPTY_FROM", "PIVOT"}
)
PAGE_QUERY_HINT = "A page may run one read-only SELECT on this agent's own tables and views."
EXTERNAL_READ_HINT = "Queries may only read this agent's own tables and views. Use data_load to import files or URLs, then query the table."


@dataclass(frozen=True)
class Token:
    kind: str  # "word" | "ident" | "punct" | "block"
    text: str
    raw: str


@dataclass(frozen=True)
class SqlClass:
    kind: str  # "read" | "create" | "refused"
    materialisable: bool = False
    target: str = ""
    verb: str = ""


def quote_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def quote_literal(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def table_identifier_parts(value: str) -> list[str] | None:
    """Split a table reference (up to 3 dot-separated parts), preserving quoted names, else None."""
    text = value.strip()
    if not text:
        return None
    parts: list[str] = []
    at = 0
    n = len(text)
    while at < n and len(parts) < 3:
        while at < n and text[at].isspace():
            at += 1
        if at >= n:
            return None
        if text[at] == '"':
            at += 1
            buf: list[str] = []
            closed = False
            while at < n:
                ch = text[at]
                at += 1
                if ch != '"':
                    buf.append(ch)
                elif at < n and text[at] == '"':
                    buf.append('"')
                    at += 1
                else:
                    closed = True
                    break
            part = "".join(buf)
            if not closed or not part:
                return None
        else:
            match = _IDENT_PART_RE.match(text[at:])
            if not match:
                return None
            part = match.group(0)
            at += len(part)
        parts.append(part)
        while at < n and text[at].isspace():
            at += 1
        if at == n:
            return parts
        if text[at] != "." or at + 1 == n:
            return None
        at += 1
    return None


def _block_comment_end(sql: str, start: int) -> int:
    depth = 0
    i = start
    n = len(sql)
    while i < n - 1:
        if sql[i] == "/" and sql[i + 1] == "*":
            depth += 1
            i += 2
            continue
        if sql[i] == "*" and sql[i + 1] == "/":
            depth -= 1
            i += 2
            if depth == 0:
                return i
            continue
        i += 1
    raise DataFailure(code="invalid_input", message="Unterminated block comment.", sql=sql)


def _literal_end(sql: str, quote: int, escapes: bool) -> int:
    j = quote + 1
    n = len(sql)
    while j < n:
        if escapes and sql[j] == "\\":
            j += 2
            continue
        if sql[j] != "'":
            j += 1
            continue
        if j + 1 < n and sql[j + 1] == "'":
            j += 2
            continue
        m = _STRING_CONTINUES.match(sql, j + 1)
        if not m:
            return j + 1
        j = m.end()
    raise DataFailure(code="invalid_input", message="Unterminated string literal.", sql=sql)


def _string_end(sql: str, quote: int) -> int:
    prev = sql[quote - 1] if quote > 0 else ""
    if prev not in ("e", "E"):
        return _literal_end(sql, quote, False)
    before = sql[quote - 2] if quote > 1 else ""
    if not before.isdigit():
        ident_char = bool(before) and (before.isalpha() or before in ("_", "$") or ord(before) >= 0x80)
        return _literal_end(sql, quote, not ident_char)
    plain = _literal_end(sql, quote, False)
    if plain != _literal_end(sql, quote, True):
        raise DataFailure(
            code="invalid_input",
            message="Put a space before E'...' so the string literal reads unambiguously.",
            sql=sql,
        )
    return plain


def single_statement(sql: str) -> tuple[list[Token], int]:
    """Tokenize top-level SQL and reject multi-statement payloads."""
    tokens: list[Token] = []
    statements = 1
    ended = False
    depth = 0
    i = 0
    n = len(sql)
    first_semi = n

    def push(kind: str, raw: str, text: str | None = None) -> None:
        if depth == 0:
            tokens.append(Token(kind=kind, text=raw if text is None else text, raw=raw))

    while i < n:
        ch = sql[i]
        nxt = sql[i + 1] if i + 1 < n else ""
        if ch == "-" and nxt == "-":
            nl = sql.find("\n", i)
            cr = sql.find("\r", i)
            candidates = [pos for pos in (nl, cr) if pos != -1]
            i = (min(candidates) + 1) if candidates else n
            continue
        if ch == "/" and nxt == "*":
            i = _block_comment_end(sql, i)
            continue
        if ch == ";":
            first_semi = min(first_semi, i)
            ended = True
            i += 1
            continue
        if ended and not ch.isspace():
            statements += 1
            ended = False
        if ch == "'":
            push("word", "'...'")
            i = _string_end(sql, i)
            continue
        if ch == "$":
            m = _DOLLAR_DELIM.match(sql, i)
            if m:
                delim = m.group(0)
                end_pos = sql.find(delim, i + len(delim))
                if end_pos == -1:
                    raise DataFailure(code="invalid_input", message="Unterminated dollar-quoted string.", sql=sql)
                push("word", "'...'")
                i = end_pos + len(delim)
                continue
        if ch == '"':
            j = i + 1
            while True:
                q = sql.find('"', j)
                if q == -1:
                    raise DataFailure(code="invalid_input", message="Unterminated quoted identifier.", sql=sql)
                if q + 1 < n and sql[q + 1] == '"':
                    j = q + 2
                    continue
                j = q + 1
                break
            push("ident", sql[i:j])
            i = j
            continue
        if ch == "(":
            push("block", "(...)")
            depth += 1
            i += 1
            continue
        if ch == ")":
            depth = max(0, depth - 1)
            i += 1
            continue
        if ch.isalpha() or ch == "_" or ord(ch) >= 0x80:
            j = i + 1
            while j < n and (sql[j].isalnum() or sql[j] in ("_", "$", ".") or ord(sql[j]) >= 0x80):
                j += 1
            raw = sql[i:j]
            push("word", raw, raw.upper())
            i = j
            continue
        if ch == ",":
            push("punct", ",")
            i += 1
            continue
        i += 1

    if statements > 1:
        raise DataFailure(
            code="invalid_input",
            message="One SQL statement per call.",
            sql=sql,
            hint="Send each statement in its own data_sql call.",
        )
    return tokens, first_semi


def _classify_tokens(tokens: list[Token], sql: str) -> SqlClass:
    i = 0
    verb = tokens[0].text
    with_clause = verb == "WITH"
    if with_clause:
        i = 1
        if i < len(tokens) and tokens[i].text == "RECURSIVE":
            i += 1
        while True:
            while i < len(tokens) and tokens[i].kind != "block":
                i += 1
            i += 1
            if i < len(tokens) and tokens[i].text == "AS":
                while i < len(tokens) and tokens[i].kind != "block":
                    i += 1
                i += 1
            if i < len(tokens) and tokens[i].kind == "punct":
                i += 1
                continue
            break
        verb = tokens[i].text if i < len(tokens) and tokens[i].kind == "word" else ""
        if not verb:
            raise DataFailure(code="invalid_input", message="A WITH clause needs a statement after it.", sql=sql)
        if verb == "WITH":
            return SqlClass(kind="refused", verb=verb)

    if verb == "EXPLAIN":
        next_idx = i + 2 if (i + 1 < len(tokens) and tokens[i + 1].text == "ANALYZE") else i + 1
        operand = tokens[next_idx:]
        if not operand:
            return SqlClass(kind="refused", verb=verb)
        planned = _classify_tokens(operand, sql)
        if planned.kind == "refused":
            return planned
        if planned.kind == "create":
            return SqlClass(kind="refused", verb="CREATE")
        return SqlClass(kind="read", materialisable=False)

    if verb in READ_VERBS:
        return SqlClass(kind="read", materialisable=with_clause or verb in MATERIALISABLE_VERBS)

    if verb == "CREATE":
        j = i + 1
        if j + 1 < len(tokens) and tokens[j].text == "OR" and tokens[j + 1].text == "REPLACE":
            j += 2
        if j < len(tokens) and tokens[j].text in ("TEMP", "TEMPORARY"):
            j += 1
        obj = tokens[j].text if j < len(tokens) else ""
        if obj not in ("TABLE", "VIEW"):
            return SqlClass(kind="refused", verb=f"CREATE {obj}".strip())
        j += 1
        if j + 2 < len(tokens) and tokens[j].text == "IF" and tokens[j + 1].text == "NOT" and tokens[j + 2].text == "EXISTS":
            j += 3
        name_parts: list[str] = []
        while j < len(tokens) and tokens[j].kind != "block" and tokens[j].text != "AS":
            name_parts.append(tokens[j].raw.rstrip("."))
            j += 1
        if j < len(tokens) and tokens[j].kind == "block":
            j += 1
        if j >= len(tokens) or tokens[j].text != "AS" or not name_parts:
            return SqlClass(kind="refused", verb=f"CREATE {obj}")
        return SqlClass(kind="create", target=".".join(name_parts))

    return SqlClass(kind="refused", verb=verb)


def classify_sql(sql: str) -> SqlClass:
    if _REPARSED_SPACES.search(sql):
        raise DataFailure(
            code="invalid_input",
            message="Replace non-ASCII whitespace characters with standard spaces.",
            sql=sql,
            hint="Use chr(160) inside string literals instead of literal NBSP.",
        )
    tokens, _ = single_statement(sql)
    if not tokens or tokens[0].kind != "word":
        raise DataFailure(code="invalid_input", message="The SQL statement is empty.", sql=sql)
    return _classify_tokens(tokens, sql)


def gate_sql(sql: str, *, allow_create: bool = False) -> SqlClass:
    """Allow reads (and optionally CREATE ... AS) and raise write_refused otherwise."""
    cls = classify_sql(sql)
    if cls.kind == "refused":
        raise DataFailure(
            code="write_refused",
            message=f"{cls.verb} is not allowed here.",
            sql=sql,
            hint=(
                "Only SELECT-style queries and CREATE [OR REPLACE] TABLE|VIEW ... AS ... run here. "
                "Use data_load to import files and data_export to write outputs."
                if allow_create
                else "Only SELECT-style queries run here."
            ),
        )
    if cls.kind == "create" and not allow_create:
        raise DataFailure(
            code="write_refused",
            message="CREATE is not allowed here.",
            sql=sql,
            hint="Run CREATE TABLE ... AS via data_sql, then show or export that table.",
        )
    return cls


def query_relation(sql: str) -> str:
    """Strip comments/trailing semicolons when embedding a statement inside SELECT * FROM (...)."""
    _, first_semi = single_statement(sql)
    # Newline before ")" so a trailing "-- comment" cannot swallow the closing paren.
    return f"({sql[:first_semi]}\n)"


def _page_refuse(message: str, sql: str) -> DataFailure:
    return DataFailure(code="write_refused", message=message, sql=sql, hint=PAGE_QUERY_HINT)


def check_page_query_ast(conn, sql: str, *, page: bool = True) -> None:
    """Verify a query via DuckDB's parser before binding. Allow-list based: only this agent's own
    tables, views and CTEs, and pure table functions. With page=False (the agent's own tools) every
    schema of the agent's database is readable, but files, URLs and external readers still are not."""

    def _refuse(message: str, _sql: str) -> DataFailure:
        if page:
            return _page_refuse(message, sql)
        return DataFailure(
            code="write_refused",
            message=message.replace("from a page", "from this tool").replace("A page cannot", "This tool cannot"),
            sql=sql,
            hint=EXTERNAL_READ_HINT,
        )

    if page:
        cls = gate_sql(sql, allow_create=False)
        if not cls.materialisable:
            raise _refuse("EXPLAIN and catalog commands cannot run from a page.", sql)

    catalog_rows = conn.execute(
        "SELECT schema_name, table_name FROM duckdb_tables() WHERE database_name IN (current_database(), 'temp') AND NOT internal "
        "UNION ALL SELECT schema_name, view_name FROM duckdb_views() WHERE database_name IN (current_database(), 'temp') AND NOT internal"
    ).fetchall()
    allowed_tables: set[str] = set()
    unqualified: set[str] = set()
    for schema, name in catalog_rows:
        s = str(schema).lower()
        if page and s not in READABLE_SCHEMAS:
            continue
        n = str(name).lower()
        allowed_tables.add(f"{s}.{n}")
        if s in ("main", "temp") if not page else s == "main":
            unqualified.add(n)

    db_name_row = conn.execute("SELECT current_database()").fetchone()
    current_db = str(db_name_row[0]).lower() if db_name_row else ""

    serialized_row = conn.execute("SELECT json_serialize_sql(?)", [sql]).fetchone()
    if not serialized_row or not serialized_row[0]:
        raise _refuse("The query could not be inspected by the parser.", sql)
    tree = json.loads(serialized_row[0])
    if tree.get("error"):
        raise DataFailure(code="sql_error", message=str(tree.get("error_message") or "Invalid SQL"), sql=sql)

    statements = tree.get("statements") or []
    if len(statements) != 1 or not isinstance(statements[0], dict):
        raise _refuse(PAGE_QUERY_HINT, sql)
    root = statements[0]
    if root.get("node", {}).get("type") != "SELECT_NODE" and root.get("type") != "SELECT_STATEMENT":
        # DuckDB json_serialize_sql marks top-level SELECT statements via SELECT_NODE/SET_OPERATION_NODE/CTE_NODE
        pass

    def check_table(node: dict[str, Any], ctes: frozenset[str]) -> None:
        tname = str(node.get("table_name") or "").lower()
        sname = str(node.get("schema_name") or "").lower()
        cname = str(node.get("catalog_name") or "").lower()
        shown = ".".join(p for p in (cname, sname, tname) if p)
        if cname and cname != current_db:
            raise _refuse(f"{shown} is not in this agent's database.", sql)
        if not sname:
            if tname in ctes or tname in unqualified:
                return
        elif f"{sname}.{tname}" in allowed_tables or (not page and sname in ("information_schema", "pg_catalog")):
            return
        raise _refuse(f"{shown or tname} is not a table or view in this agent's database.", sql)

    def visit(node: Any, ctes: frozenset[str]) -> None:
        if isinstance(node, list):
            for item in node:
                visit(item, ctes)
            return
        if not isinstance(node, dict):
            return
        cte_map = node.get("cte_map")
        entries = cte_map.get("map") if isinstance(cte_map, dict) and isinstance(cte_map.get("map"), list) else []
        scope = set(ctes)
        for entry in entries:
            key = entry.get("key") if isinstance(entry, dict) else None
            cname = key.lower() if isinstance(key, str) and _PLAIN_NAME_RE.match(key) else None
            val = entry.get("value") if isinstance(entry, dict) else None
            qnode = val.get("query", {}).get("node") if isinstance(val, dict) and isinstance(val.get("query"), dict) else None
            if isinstance(qnode, dict) and qnode.get("type") == "RECURSIVE_CTE_NODE" and cname:
                own = frozenset(scope | {cname})
                for k, v in qnode.items():
                    visit(v, frozenset(scope) if k == "left" else own)
            else:
                visit(entry, frozenset(scope))
            if cname:
                scope.add(cname)

        frozen_scope = frozenset(scope)
        if node.get("class") == "FUNCTION" and isinstance(node.get("function_name"), str):
            fname = node["function_name"].lower()
            if fname in SETTINGS_FUNCTIONS:
                raise _refuse(f"{node['function_name']}() cannot run from a page.", sql)

        is_table_ref = (
            isinstance(node.get("type"), str)
            and node.get("class") is None
            and "alias" in node
            and "sample" in node
        )
        if is_table_ref:
            rtype = str(node["type"])
            if rtype not in SAFE_TABLE_REFS:
                raise _refuse(f"A page cannot read {rtype.lower().replace('_', ' ')}.", sql)
            if rtype == "TABLE_FUNCTION":
                fn = node.get("function")
                fname = fn.get("function_name", "") if isinstance(fn, dict) else ""
                if not isinstance(fname, str) or fname.lower() not in PURE_TABLE_FUNCTIONS:
                    raise _refuse(
                        f"{fname or 'That table function'}() cannot run from a page: external readers are disabled.",
                        sql,
                    )
            if rtype == "BASE_TABLE":
                check_table(node, frozen_scope)

        for k, v in node.items():
            if k != "cte_map":
                visit(v, frozen_scope)

    visit(tree, frozenset())


_CREATE_HEAD = re.compile(
    r'(?is)^\s*create\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(?:table|view)\s+(?:if\s+not\s+exists\s+)?'
    r'(?:"(?:[^"]|"")+"|[\w$]+)(?:\s*\.\s*(?:"(?:[^"]|"")+"|[\w$]+)){0,2}\s*(?:\([^()]*\)\s*)?as\s+'
)
_EXPLAIN_HEAD = re.compile(r"(?is)^\s*explain(?:\s+analyze)?\s+")
_DESCRIBE_HEAD = re.compile(r"(?is)^\s*(?:describe|summarize)\s+")
_QUERY_START = re.compile(r"(?is)^\s*(?:select|with|from|values|pivot|unpivot|\()")


def inspectable_select(sql: str) -> str | None:
    """The SELECT inside an agent statement, for the external-read check; None if it reads no relations.
    Fails closed (write_refused) when a CREATE cannot be taken apart."""
    tokens, first_semi = single_statement(sql)
    text = sql[:first_semi]
    verb = tokens[0].text if tokens else ""
    if verb == "SHOW":
        return None
    if verb == "EXPLAIN":
        return inspectable_select(_EXPLAIN_HEAD.sub("", text, count=1))
    if verb in ("DESCRIBE", "SUMMARIZE"):
        rest = _DESCRIBE_HEAD.sub("", text, count=1)
        return rest if _QUERY_START.match(rest) else f"SELECT * FROM {rest}"
    if verb == "CREATE":
        match = _CREATE_HEAD.match(text)
        if not match:
            raise DataFailure(
                code="write_refused",
                message="That CREATE statement could not be inspected.",
                sql=sql,
                hint="Use CREATE [OR REPLACE] TABLE|VIEW name AS SELECT ...",
            )
        return text[match.end():]
    return text
