"""Compile compact SuparChartSpec objects into reduced DuckDB SQL and Vega-Lite specifications."""

import re
from typing import Any

from app.services.data_sql import quote_ident
from app.services.data_types import DATA_LIMITS, DataFailure

CHART_SQL_LIMIT = DATA_LIMITS["chartMaxMarks"] + 1
TOP_N_DEFAULT = 20
BINS_DEFAULT = 30
TIME_BUCKETS_TARGET = 500
M4_WIDTH = 800
SAMPLE_SEED = 42

CHART_TYPES = frozenset({"bar", "line", "area", "scatter", "histogram", "pie", "heatmap"})
AGGS = frozenset({"count", "sum", "avg", "min", "max", "median"})
SORTS = frozenset({"x", "-x", "y", "-y"})
TIME_UNITS = {
    "hour": "INTERVAL 1 HOUR",
    "day": "INTERVAL 1 DAY",
    "week": "INTERVAL 1 WEEK",
    "month": "INTERVAL 1 MONTH",
    "quarter": "INTERVAL 3 MONTH",
    "year": "INTERVAL 1 YEAR",
}

_INTEGER_RE = re.compile(r"^U?(?:TINYINT|SMALLINT|INTEGER|INT\d*|BIGINT|HUGEINT)$", re.IGNORECASE)
_NUMERIC_RE = re.compile(
    r"^(?:U?TINYINT|U?SMALLINT|U?INTEGER|U?INT\d*|U?BIGINT|U?HUGEINT|FLOAT|REAL|DOUBLE|DECIMAL|NUMERIC)\b",
    re.IGNORECASE,
)
_TEMPORAL_RE = re.compile(r"^(?:DATE|TIMESTAMP)", re.IGNORECASE)

_IDENT_PART = r'(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)'
_FROM_TARGET_RE = re.compile(rf"^(?:\([\s\S]+\)|{_IDENT_PART}(?:\.{_IDENT_PART}){{0,2}})$")

_TIME_AXIS = {
    "formatType": "time",
    "format": {
        "year": "%Y",
        "quarter": "%b",
        "month": "%b",
        "week": "%b %-d",
        "date": "%b %-d",
        "hours": "%-I %p",
        "minutes": "%-I:%M %p",
        "seconds": "%-I:%M:%S",
        "milliseconds": "%-I:%M:%S.%L",
    },
}
_MONEY_FMT = ",.4~g"


def column_class(col_type: str) -> str:
    t = col_type.strip().upper()
    if "[" in t or re.match(r"^(?:STRUCT|MAP|LIST|UNION)\b", t):
        return "categorical"
    if t in ("BOOLEAN", "BOOL"):
        return "boolean"
    if _TEMPORAL_RE.match(t):
        return "temporal"
    if _NUMERIC_RE.match(t):
        return "numeric"
    return "categorical"


def _vega_type(cls: str) -> str:
    if cls == "numeric":
        return "quantitative"
    if cls == "temporal":
        return "temporal"
    return "nominal"


def _fail(message: str, *, hint: str | None = None, candidates: list[str] | None = None) -> DataFailure:
    return DataFailure(code="spec_invalid", message=message, hint=hint, candidates=candidates)


def _candidates_for(name: str, columns: list[dict[str, Any]]) -> list[str]:
    needle = name.lower()

    def score(col_name: str) -> tuple[int, str]:
        h = col_name.lower()
        if h == needle:
            return (0, h)
        if needle in h or h in needle:
            return (1, h)
        if h and needle and h[0] == needle[0]:
            return (2, h)
        return (3, h)

    return sorted([str(c["name"]) for c in columns], key=score)[:8]


def _resolve(role: str, name: Any, columns: list[dict[str, Any]]) -> dict[str, Any]:
    if not isinstance(name, str) or not name:
        raise _fail(f"{role} must name a column")
    col = next((c for c in columns if c.get("name") == name), None)
    if col is None:
        cands = _candidates_for(name, columns)
        raise _fail(
            f'Column "{name}" ({role}) is not in the result',
            hint=f"Columns: {', '.join(cands)}" if cands else "The result has no columns",
            candidates=cands,
        )
    return {
        "column": col,
        "name": str(col["name"]),
        "type": str(col.get("type") or "VARCHAR"),
        "cls": column_class(str(col.get("type") or "VARCHAR")),
        "id": f"src.{quote_ident(str(col['name']))}",
    }


def _check_spec(spec: Any) -> None:
    if not isinstance(spec, dict):
        raise _fail("chart must be an object")
    ctype = spec.get("type")
    if ctype not in CHART_TYPES:
        raise _fail(f"chart.type must be one of {', '.join(sorted(CHART_TYPES))}")
    if spec.get("agg") is not None and spec["agg"] not in AGGS:
        raise _fail(f"chart.agg must be one of {', '.join(sorted(AGGS))}")
    if spec.get("sort") is not None and spec["sort"] not in SORTS:
        raise _fail(f"chart.sort must be one of {', '.join(sorted(SORTS))}")
    if spec.get("timeUnit") is not None and spec["timeUnit"] not in TIME_UNITS:
        raise _fail(f"chart.timeUnit must be one of {', '.join(TIME_UNITS.keys())}")
    for key in ("limit", "bins"):
        val = spec.get(key)
        if val is not None:
            if isinstance(val, bool) or not isinstance(val, int) or val < 1 or val > DATA_LIMITS["chartMaxMarks"]:
                raise _fail(f"chart.{key} must be an integer between 1 and {DATA_LIMITS['chartMaxMarks']}")
    if spec.get("stack") is not None and not isinstance(spec["stack"], bool):
        raise _fail("chart.stack must be true or false")


def _categorical(x: dict[str, Any], channel: str, spec: dict[str, Any]) -> dict[str, Any]:
    s = spec.get("sort")
    sort_val = "descending" if s == "-x" else (s if s in ("y", "-y") else None)
    enc: dict[str, Any] = {"field": channel, "type": "nominal", "title": x["name"]}
    if sort_val:
        enc["sort"] = sort_val
    return {
        "expr": f"CAST({x['id']} AS VARCHAR)",
        "end": None,
        "cte": None,
        "encoding": enc,
        "endEncoding": None,
        "tooltip": [{"field": channel, "type": "nominal", "title": x["name"]}],
        "reduction": {"method": "group", "note": f"grouped by {x['name']}"},
    }


def _binned(x: dict[str, Any], channel: str, bins: int, bars: bool) -> dict[str, Any]:
    v = f"CAST({x['id']} AS DOUBLE)"
    whole = bool(_INTEGER_RE.match(x["type"].strip()))
    width_expr = (
        f"greatest(1, ceil((max({v}) - min({v}) + 1) / {bins}))"
        if whole
        else f"CASE WHEN max({v}) = min({v}) THEN 1 ELSE (max({v}) - min({v})) / {bins} END"
    )
    cte_name = f"bins_{channel}"
    cte = {
        "name": cte_name,
        "body": f"\n  SELECT min({v}) AS lo,\n         {width_expr} AS width\n  FROM src\n  WHERE isfinite({v})\n",
    }
    bin_idx = f"CASE WHEN isfinite({v}) THEN least(floor(({v} - {cte_name}.lo) / {cte_name}.width), {bins - 1}) ELSE NULL END"
    start = f"{cte_name}.lo + {bin_idx} * {cte_name}.width"
    end_ch = f"{channel}2"
    if bars:
        enc: dict[str, Any] = {"field": channel, "type": "quantitative", "title": x["name"], "bin": "binned"}
        if whole:
            enc["axis"] = {"format": "d"}
        return {
            "expr": start,
            "end": {"channel": end_ch, "expr": f"{cte_name}.lo + ({bin_idx} + 1) * {cte_name}.width"},
            "cte": cte,
            "encoding": enc,
            "endEncoding": {"field": end_ch},
            "tooltip": [
                {"field": channel, "type": "quantitative", "title": f"{x['name']} from", "format": ".4~g"},
                {"field": end_ch, "type": "quantitative", "title": "to", "format": ".4~g"},
            ],
            "reduction": {"method": "bins", "note": f"{bins} equal-width bins of {x['name']}"},
        }
    return {
        "expr": f"{start} + {cte_name}.width / 2",
        "end": None,
        "cte": cte,
        "encoding": {"field": channel, "type": "quantitative", "title": x["name"]},
        "endEncoding": None,
        "tooltip": [{"field": channel, "type": "quantitative", "title": x["name"], "format": ".4~g"}],
        "reduction": {"method": "bins", "note": f"{bins} equal-width bins of {x['name']}"},
    }


def _time_bucketed(x: dict[str, Any], channel: str, spec: dict[str, Any], bars: bool) -> dict[str, Any]:
    is_date = x["type"].strip().upper() == "DATE"
    tunit = spec.get("timeUnit")
    cte = None
    if tunit:
        unit = TIME_UNITS[tunit]
    else:
        cte_name = f"span_{channel}"
        steps = [
            ("INTERVAL 1 HOUR", 3600, 86400),
            ("INTERVAL 1 DAY", 86400, 7 * 86400),
            ("INTERVAL 1 WEEK", 604800, 28 * 86400),
            ("INTERVAL 1 MONTH", 2629800, 89 * 86400),
            ("INTERVAL 3 MONTH", 7889400, 365 * 86400),
        ]
        whens = "\n".join(
            f"    WHEN span <= {TIME_BUCKETS_TARGET * sec} AND step < {nxt} THEN {iv}"
            for iv, sec, nxt in steps
            if not (is_date and iv == "INTERVAL 1 HOUR")
        )
        cte = {
            "name": cte_name,
            "body": (
                "\n  SELECT CASE\n"
                f"{whens}\n"
                "    ELSE INTERVAL 1 YEAR END AS unit\n"
                "  FROM (\n"
                "    SELECT epoch(max(v) - min(v)) AS span, coalesce(min(gap), 0) AS step\n"
                "    FROM (\n"
                "      SELECT v, epoch(v - lag(v) OVER (ORDER BY v)) AS gap\n"
                f"      FROM (SELECT DISTINCT CAST({x['id']} AS TIMESTAMP) AS v FROM src WHERE {x['id']} IS NOT NULL)\n"
                "    )\n"
                "  )\n"
            ),
        }
        unit = f"{cte_name}.unit"

    bucket = f"time_bucket({unit}, {x['id']})"
    end_ch = f"{channel}2"
    unit_note = f"by {tunit}" if tunit else f"by hour, day, week, month, quarter or year (under {TIME_BUCKETS_TARGET} buckets)"
    return {
        "expr": bucket,
        "end": {"channel": end_ch, "expr": f"{bucket} + {unit}"} if bars else None,
        "cte": cte,
        "encoding": {"field": channel, "type": "temporal", "title": x["name"], "axis": _TIME_AXIS},
        "endEncoding": {"field": end_ch} if bars else None,
        "tooltip": [{"field": channel, "type": "temporal", "title": x["name"]}],
        "reduction": {"method": "timeBucket", "note": f"{x['name']} bucketed {unit_note}"},
    }


def _dimension(x: dict[str, Any], channel: str, spec: dict[str, Any], bars: bool) -> dict[str, Any]:
    if x["cls"] == "numeric":
        return _binned(x, channel, spec.get("bins") or BINS_DEFAULT, bars)
    if x["cls"] == "temporal":
        return _time_bucketed(x, channel, spec, bars)
    return _categorical(x, channel, spec)


def _measure(spec: dict[str, Any], y: dict[str, Any] | None) -> dict[str, str]:
    agg = spec.get("agg") or ("sum" if y is not None else "count")
    if agg == "count":
        return (
            {"expr": f"count({y['id']})", "title": f"count of {y['name']}", "type": "quantitative"}
            if y is not None
            else {"expr": "count(*)", "title": "count", "type": "quantitative"}
        )
    if y is None:
        raise _fail(f'agg "{agg}" needs y', hint="Name a column in y, or omit agg to count rows")
    if agg in ("min", "max"):
        if y["cls"] not in ("numeric", "temporal"):
            raise _fail(f'agg "{agg}" needs a numeric or date y; "{y["name"]}" is {y["type"]}')
        return {"expr": f"{agg}({y['id']})", "title": f"{agg}({y['name']})", "type": _vega_type(y["cls"])}
    if y["cls"] != "numeric":
        raise _fail(f'agg "{agg}" needs a numeric y; "{y["name"]}" is {y["type"]}')
    return {"expr": f"{agg}({y['id']})", "title": f"{agg}({y['name']})", "type": "quantitative"}


def _vega_lite_spec(mark: str, encoding: dict[str, Any], tooltip: list[dict[str, Any]]) -> dict[str, Any]:
    ranged = mark == "bar" and "x2" in encoding
    return {
        "$schema": "https://vega.github.io/schema/vega-lite/v6.json",
        "width": "container",
        "height": 280,
        "data": {"name": "table"},
        "mark": {"type": mark, "orient": "vertical"} if ranged else {"type": mark},
        "encoding": {**encoding, "tooltip": tooltip},
    }


def _top_n_ctes(x_expr: str, measure_expr: str, n: int) -> list[dict[str, str]]:
    return [
        {
            "name": "kept",
            "body": f"\n  SELECT {x_expr} AS x\n  FROM src\n  GROUP BY ALL\n  ORDER BY {measure_expr} DESC NULLS LAST, x\n  LIMIT {n}\n",
        },
        {
            "name": "other_bucket",
            "body": (
                "\n  SELECT label\n  FROM (\n"
                "    SELECT i, CASE WHEN i = 0 THEN 'other' ELSE 'other (' || CAST(i + 1 AS VARCHAR) || ')' END AS label\n"
                f"    FROM range({n + 1}) candidates(i)\n"
                "  ) labels\n  WHERE NOT EXISTS (SELECT 1 FROM kept WHERE x = label)\n  ORDER BY i\n  LIMIT 1\n"
            ),
        },
    ]


def _fold_to_other(x_expr: str) -> str:
    return f"CASE WHEN {x_expr} IN (SELECT x FROM kept) THEN {x_expr} ELSE (SELECT label FROM other_bucket) END"


def _plan_m4(x: dict[str, Any], y: dict[str, Any], color: dict[str, Any] | None, mark: str) -> dict[str, Any]:
    t = f"epoch_ms(CAST({x['id']} AS TIMESTAMP))"
    partition = "px, color" if color else "px"
    selects = [f"{x['id']} AS x", f"CAST({y['id']} AS DOUBLE) AS y"]
    if color:
        selects.append(f"CAST({color['id']} AS VARCHAR) AS color")
    ctes = [
        {"name": "span", "body": f"\n  SELECT min({t}) AS t0, max({t}) AS t1\n  FROM src\n  WHERE {x['id']} IS NOT NULL AND {y['id']} IS NOT NULL\n"},
        {
            "name": "px",
            "body": (
                f"\n  SELECT least(floor({M4_WIDTH} * ({t} - span.t0) / greatest(span.t1 - span.t0, 1)), {M4_WIDTH - 1}) AS px,\n"
                f"         {', '.join(selects)}\n"
                f"  FROM src, span\n  WHERE {x['id']} IS NOT NULL AND {y['id']} IS NOT NULL\n"
            ),
        },
    ]
    windows = "\n     OR ".join(
        f"row_number() OVER (PARTITION BY {partition} {order}) = 1"
        for order in ("ORDER BY x", "ORDER BY x DESC", "ORDER BY y, x", "ORDER BY y DESC, x")
    )
    body = f"SELECT x, y{', color' if color else ''}\nFROM px\nQUALIFY {windows}\nORDER BY {'color, x' if color else 'x'}"
    y_enc: dict[str, Any] = {"field": "y", "type": "quantitative", "title": y["name"]}
    if mark == "area":
        y_enc["stack"] = None
    enc: dict[str, Any] = {"x": {"field": "x", "type": "temporal", "title": x["name"], "axis": _TIME_AXIS}, "y": y_enc}
    tooltip = [
        {"field": "x", "type": "temporal", "title": x["name"]},
        {"field": "y", "type": "quantitative", "title": y["name"], "format": _MONEY_FMT},
    ]
    if color:
        enc["color"] = {"field": "color", "type": _vega_type(color["cls"]), "title": color["name"]}
        tooltip.append({"field": "color", "type": "nominal", "title": color["name"]})
    return {
        "ctes": ctes,
        "body": body,
        "vegaLite": _vega_lite_spec(mark, enc, tooltip),
        "reduction": {
            "method": "m4",
            "note": f"M4: first, last, min and max {y['name']} per pixel column at {M4_WIDTH} px" + (f", by {color['name']}" if color else ""),
        },
    }


def _plan_cartesian(spec: dict[str, Any], x: dict[str, Any], y: dict[str, Any] | None, color: dict[str, Any] | None) -> dict[str, Any]:
    bars = spec["type"] in ("bar", "histogram")
    mark = "bar" if bars else spec["type"]
    if not bars and x["cls"] == "temporal" and y is not None and y["cls"] == "numeric" and not spec.get("agg") and not spec.get("timeUnit"):
        return _plan_m4(x, y, color, mark)

    m = _measure(spec, y)
    dim = _dimension(x, "x", spec, bars)
    ctes = [dim["cte"]] if dim["cte"] else []
    x_expr = dim["expr"]
    reduction = dict(dim["reduction"])
    if x["cls"] in ("categorical", "boolean"):
        n = spec.get("limit") or TOP_N_DEFAULT
        ctes.extend(_top_n_ctes(x_expr, m["expr"], n))
        x_expr = _fold_to_other(x_expr)
        reduction = {"method": "topN", "note": f"top {n} of {x['name']} by {m['title']}, the rest grouped as other"}

    selects = [f"{x_expr} AS x"]
    if dim["end"]:
        selects.append(f"{dim['end']['expr']} AS {dim['end']['channel']}")
    if color:
        selects.append(f"CAST({color['id']} AS VARCHAR) AS color")
    selects.append(f"{m['expr']} AS y")
    frm = f"src, {dim['cte']['name']}" if dim["cte"] else "src"
    s = spec.get("sort")
    order_by = "y DESC" if s == "-y" else ("y" if s == "y" else ("x DESC" if s == "-x" else "x"))
    body = f"SELECT {', '.join(selects)}\nFROM {frm}\nGROUP BY ALL\nORDER BY {order_by}"

    y_enc: dict[str, Any] = {"field": "y", "type": m["type"], "title": m["title"]}
    enc: dict[str, Any] = {"x": dim["encoding"], "y": y_enc}
    if dim["endEncoding"]:
        enc["x2"] = dim["endEncoding"]
    tooltip = list(dim["tooltip"])
    if color:
        enc["color"] = {"field": "color", "type": "nominal", "title": color["name"]}
        tooltip.append({"field": "color", "type": "nominal", "title": color["name"]})
        if spec.get("stack") is False:
            y_enc["stack"] = None
            if bars and x["cls"] in ("categorical", "boolean"):
                enc["xOffset"] = {"field": "color"}
            elif mark != "line":
                enc["opacity"] = {"value": 0.6}
        reduction["note"] = f"{reduction['note']}, by {color['name']}"
    y_tip: dict[str, Any] = {"field": "y", "type": m["type"], "title": m["title"]}
    if m["type"] == "quantitative":
        y_tip["format"] = _MONEY_FMT
    tooltip.append(y_tip)
    return {"ctes": ctes, "body": body, "vegaLite": _vega_lite_spec(mark, enc, tooltip), "reduction": reduction}


def _plan_pie(spec: dict[str, Any], x: dict[str, Any], y: dict[str, Any] | None) -> dict[str, Any]:
    m = _measure(spec, y)
    n = spec.get("limit") or TOP_N_DEFAULT
    x_expr = f"CAST({x['id']} AS VARCHAR)"
    ctes = _top_n_ctes(x_expr, m["expr"], n)
    folded = _fold_to_other(x_expr)
    s = spec.get("sort")
    order_by = "y" if s == "y" else ("x DESC" if s == "-x" else ("x" if s == "x" else "y DESC"))
    cat_order = s in ("x", "-x")
    body = f"SELECT {folded} AS x,\n       {m['expr']} AS y\nFROM src\nGROUP BY ALL\nORDER BY {order_by}"
    enc: dict[str, Any] = {
        "theta": {"field": "y", "type": "quantitative", "title": m["title"]},
        "color": {"field": "x", "type": "nominal", "title": x["name"]},
        "order": {
            "field": "x" if cat_order else "y",
            "type": "nominal" if cat_order else "quantitative",
            "sort": "ascending" if s in ("x", "y") else "descending",
        },
    }
    tooltip = [
        {"field": "x", "type": "nominal", "title": x["name"]},
        {"field": "y", "type": "quantitative", "title": m["title"], "format": _MONEY_FMT},
    ]
    return {
        "ctes": ctes,
        "body": body,
        "vegaLite": _vega_lite_spec("arc", enc, tooltip),
        "reduction": {"method": "topN", "note": f"top {n} of {x['name']} by {m['title']}, the rest grouped as other"},
    }


def _plan_scatter(x: dict[str, Any], y: dict[str, Any] | None, color: dict[str, Any] | None, size: dict[str, Any] | None) -> dict[str, Any]:
    if y is None:
        raise _fail("scatter needs y", hint="Name the column for the y axis")
    if size is not None and size["cls"] != "numeric":
        raise _fail(f'size needs a numeric column; "{size["name"]}" is {size["type"]}')
    selects = [f"{x['id']} AS x", f"{y['id']} AS y"]
    if color:
        selects.append(f"{color['id']} AS color")
    if size:
        selects.append(f"{size['id']} AS size")
    req = [axis for axis in (x, y) if axis["cls"] in ("numeric", "temporal")]
    source = f"(SELECT * FROM src WHERE {' AND '.join(a['id'] + ' IS NOT NULL' for a in req)}) AS src" if req else "src"
    body = f"SELECT {', '.join(selects)}\nFROM {source} USING SAMPLE reservoir({DATA_LIMITS['chartMaxMarks']} ROWS) REPEATABLE ({SAMPLE_SEED})"
    enc: dict[str, Any] = {
        "x": {"field": "x", "type": _vega_type(x["cls"]), "title": x["name"]},
        "y": {"field": "y", "type": _vega_type(y["cls"]), "title": y["name"]},
    }
    tooltip: list[dict[str, Any]] = [
        {"field": "x", "type": _vega_type(x["cls"]), "title": x["name"]},
        {"field": "y", "type": _vega_type(y["cls"]), "title": y["name"]},
    ]
    if color:
        enc["color"] = {"field": "color", "type": _vega_type(color["cls"]), "title": color["name"]}
        tooltip.append({"field": "color", "type": _vega_type(color["cls"]), "title": color["name"]})
    if size:
        enc["size"] = {"field": "size", "type": "quantitative", "title": size["name"]}
        tooltip.append({"field": "size", "type": "quantitative", "title": size["name"]})
    return {
        "ctes": [],
        "body": body,
        "vegaLite": _vega_lite_spec("point", enc, tooltip),
        "reduction": {"method": "sample", "note": f"reservoir sample of up to {DATA_LIMITS['chartMaxMarks']:,} rows"},
    }


def _plan_heatmap(spec: dict[str, Any], x: dict[str, Any], y: dict[str, Any] | None, color: dict[str, Any] | None) -> dict[str, Any]:
    if color is None:
        raise _fail("heatmap needs color: the second axis column", hint="x and color are the two axes; y (or count) colors the cells")
    m = _measure(spec, y)
    unsorted = {**spec, "sort": None}
    dx = _dimension(x, "x", unsorted, True)
    dy = _dimension(color, "y", unsorted, True)
    ctes = [c for c in (dx["cte"], dy["cte"]) if c is not None]
    selects = [f"{dx['expr']} AS x"]
    if dx["end"]:
        selects.append(f"{dx['end']['expr']} AS {dx['end']['channel']}")
    selects.append(f"{dy['expr']} AS y")
    if dy["end"]:
        selects.append(f"{dy['end']['expr']} AS {dy['end']['channel']}")
    selects.append(f"{m['expr']} AS color")
    frm = ", ".join(["src", *(c["name"] for c in ctes)])
    body = f"SELECT {', '.join(selects)}\nFROM {frm}\nGROUP BY ALL\nORDER BY x, y"
    enc: dict[str, Any] = {"x": dx["encoding"], "y": dy["encoding"], "color": {"field": "color", "type": m["type"], "title": m["title"]}}
    if dx["endEncoding"]:
        enc["x2"] = dx["endEncoding"]
    if dy["endEncoding"]:
        enc["y2"] = dy["endEncoding"]
    color_tip: dict[str, Any] = {"field": "color", "type": m["type"], "title": m["title"]}
    if m["type"] == "quantitative":
        color_tip["format"] = _MONEY_FMT
    tooltip = [*dx["tooltip"], *dy["tooltip"], color_tip]
    return {
        "ctes": ctes,
        "body": body,
        "vegaLite": _vega_lite_spec("rect", enc, tooltip),
        "reduction": {"method": "group", "note": f"{m['title']} by {x['name']} and {color['name']}"},
    }


def compile_chart(spec: dict[str, Any], columns: list[dict[str, Any]], frm: str) -> dict[str, Any]:
    """Compile a SuparChartSpec into {sql, vegaLite, reduction}."""
    _check_spec(spec)
    source = frm.strip() if isinstance(frm, str) else ""
    if not _FROM_TARGET_RE.match(source):
        raise DataFailure(code="invalid_input", message="from must be a table name or parenthesised subquery")

    x = _resolve("x", spec.get("x"), columns)
    y = _resolve("y", spec["y"], columns) if spec.get("y") is not None else None
    color = _resolve("color", spec["color"], columns) if spec.get("color") is not None else None
    size = _resolve("size", spec["size"], columns) if spec.get("size") is not None else None

    if size is not None and spec["type"] != "scatter":
        raise _fail(f"size applies to scatter only, not {spec['type']}")
    if spec["type"] == "pie" and color is not None:
        raise _fail("pie takes x and y only; drop color", hint="Use bar for multiple colored series")

    ctype = spec["type"]
    if ctype == "pie":
        plan = _plan_pie(spec, x, y)
    elif ctype == "scatter":
        plan = _plan_scatter(x, y, color, size)
    elif ctype == "heatmap":
        plan = _plan_heatmap(spec, x, y, color)
    else:
        plan = _plan_cartesian(spec, x, y, color)

    all_ctes = [{"name": "src", "body": f"SELECT * FROM {source}"}, *plan["ctes"]]
    cte_sql = ",\n".join(f"{c['name']} AS ({c['body']})" for c in all_ctes)
    sql = f"WITH {cte_sql}\n{plan['body']}\nLIMIT {CHART_SQL_LIMIT}"
    return {"sql": sql, "vegaLite": plan["vegaLite"], "reduction": plan["reduction"]}
