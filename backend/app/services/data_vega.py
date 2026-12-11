"""Vega-Lite spec validation (no inline data/URLs) and server-side SVG/PNG chart rendering."""

from copy import deepcopy
from typing import Any

from app.services.data_charts import column_class
from app.services.data_types import DataFailure

_INLINE_DATA_KEYS = ("values", "url", "sequence", "graticule", "sphere")
_DEFAULT_WIDTH = 720

VEGA_FONT = '"Inter", -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif'
VEGA_CATEGORY_RANGE = [
    "#3b82f6",
    "#ea580c",
    "#059669",
    "#c026d3",
    "#a16207",
    "#8b5cf6",
    "#0d9488",
    "#e11d48",
    "#4d7c0f",
    "#6b7280",
]
_INK = {
    "dark": {"text": "#fcfcfc", "muted": "#a3a3a3", "hairline": "#333333", "surface": "#111111"},
    "light": {"text": "#1a1a18", "muted": "#6b6559", "hairline": "#c8bda8", "surface": "#fbf8f2"},
}


def vega_surface(theme: str = "light") -> str:
    return _INK["dark" if theme == "dark" else "light"]["surface"]


def vega_config(theme: str = "light") -> dict[str, Any]:
    ink = _INK["dark" if theme == "dark" else "light"]
    text = {"font": VEGA_FONT, "labelFont": VEGA_FONT, "titleFont": VEGA_FONT, "labelFontSize": 11, "titleFontSize": 11, "titleFontWeight": 500}
    return {
        "background": "transparent",
        "font": VEGA_FONT,
        "padding": 8,
        "view": {"stroke": None},
        "title": {"color": ink["text"], "subtitleColor": ink["muted"], "font": VEGA_FONT, "fontSize": 13, "fontWeight": 600, "anchor": "start", "offset": 12},
        "axis": {
            **text,
            "labelColor": ink["muted"],
            "titleColor": ink["muted"],
            "titlePadding": 8,
            "labelPadding": 6,
            "domainColor": ink["hairline"],
            "domainWidth": 1,
            "tickColor": ink["hairline"],
            "tickSize": 4,
            "gridColor": ink["hairline"],
            "gridWidth": 1,
            "gridOpacity": 0.6,
        },
        "axisX": {"grid": False},
        "axisY": {"grid": True, "domain": False, "ticks": False},
        "legend": {
            **text,
            "labelColor": ink["muted"],
            "titleColor": ink["muted"],
            "symbolSize": 60,
            "symbolType": "circle",
            "labelLimit": 140,
            "padding": 0,
            "rowPadding": 2,
            "columnPadding": 8,
            "offset": 12,
        },
        "range": {
            "category": list(VEGA_CATEGORY_RANGE),
            "heatmap": {"scheme": "viridis" if theme == "dark" else "blues"},
            "ramp": {"scheme": "viridis" if theme == "dark" else "blues"},
        },
        "mark": {"color": VEGA_CATEGORY_RANGE[0]},
        "line": {"strokeWidth": 2, "strokeJoin": "round", "strokeCap": "round"},
        "area": {"opacity": 0.75, "line": False},
        "point": {"filled": True, "size": 36, "opacity": 0.8},
        "circle": {"size": 36, "opacity": 0.8},
        "arc": {"stroke": ink["surface"], "strokeWidth": 1},
        "rect": {"stroke": ink["surface"], "strokeWidth": 1},
        "text": {"color": ink["text"], "font": VEGA_FONT},
        "scale": {"bandPaddingInner": 0.25},
    }


def _refuse_inline_data(node: Any, path: str) -> None:
    if isinstance(node, list):
        for i, item in enumerate(node):
            _refuse_inline_data(item, f"{path}[{i}]")
        return
    if not isinstance(node, dict):
        return
    for key, val in node.items():
        here = f"{path}.{key}" if path else key
        if key == "datasets" and path == "":
            raise DataFailure(
                code="spec_invalid",
                message="datasets: inline data is not allowed; rows come from the card's SQL.",
                hint='Remove datasets and use data: {"name": "table"}',
            )
        if key == "data" and (val is None or isinstance(val, dict)):
            if val is None or any(k in val for k in _INLINE_DATA_KEYS):
                raise DataFailure(
                    code="spec_invalid",
                    message=f"{here}: inline data is not allowed; rows come from the card's SQL.",
                    hint='Use data: {"name": "table"}',
                )
            if val.get("name") != "table":
                raise DataFailure(
                    code="spec_invalid",
                    message=f'{here}: data must be {{"name": "table"}}',
                    hint="The card SQL result is bound dynamically as table.",
                )
        _refuse_inline_data(val, here)


def validate_vega_lite(spec_input: Any) -> dict[str, Any]:
    """Ensure a user/agent Vega-Lite spec contains no inline data and compiles cleanly."""
    if not isinstance(spec_input, dict):
        raise DataFailure(code="spec_invalid", message="vegaLite must be a JSON object.")
    spec = deepcopy(spec_input)
    spec.setdefault("data", {"name": "table"})
    spec.setdefault("$schema", "https://vega.github.io/schema/vega-lite/v6.json")
    if ("mark" in spec or "layer" in spec) and "width" not in spec:
        spec["width"] = "container"

    _refuse_inline_data(spec, "")

    try:
        import vl_convert as vlc  # noqa: PLC0415

        test_spec = deepcopy(spec)
        if test_spec.get("width") == "container":
            test_spec["width"] = _DEFAULT_WIDTH
        test_spec["datasets"] = {"table": []}
        vlc.vegalite_to_vega(test_spec)
    except DataFailure:
        raise
    except Exception as exc:  # noqa: BLE001
        raise DataFailure(code="spec_invalid", message=f"Vega-Lite spec does not compile: {exc}") from exc
    return spec


def _row_objects(rows: list[list[Any]], columns: list[dict[str, Any]]) -> list[dict[str, Any]]:
    coercers = [column_class(str(c.get("type") or "")) for c in columns]
    out: list[dict[str, Any]] = []
    for row in rows:
        datum: dict[str, Any] = {}
        for i, col in enumerate(columns):
            val = row[i] if i < len(row) else None
            if val is not None and coercers[i] == "numeric" and isinstance(val, str):
                try:
                    num = float(val)
                    val = int(val) if val.isdigit() else num
                except ValueError:
                    pass
            datum[str(col["name"])] = val
        out.append(datum)
    return out


def _sized_spec(vega_lite: dict[str, Any], rows: list[dict[str, Any]], theme: str, width: int | None) -> dict[str, Any]:
    spec = deepcopy(vega_lite)
    w = width or _DEFAULT_WIDTH
    if spec.get("width") == "container" or ("width" not in spec and ("mark" in spec or "layer" in spec)):
        spec["width"] = w
    cfg = vega_config(theme)
    if theme == "dark":
        cfg["background"] = vega_surface(theme)
    existing_cfg = spec.get("config") if isinstance(spec.get("config"), dict) else {}
    spec["config"] = {**cfg, **existing_cfg}
    spec["data"] = {"name": "table"}
    spec["datasets"] = {"table": rows}
    return spec


def render_chart_svg(
    vega_lite: dict[str, Any],
    rows: list[list[Any]],
    columns: list[dict[str, Any]],
    *,
    theme: str = "light",
    width: int | None = None,
) -> str:
    try:
        import vl_convert as vlc  # noqa: PLC0415
    except Exception as exc:  # noqa: BLE001
        raise DataFailure(code="engine_unavailable", message=f"Chart renderer unavailable: {exc}") from exc

    spec = _sized_spec(vega_lite, _row_objects(rows, columns), theme, width)
    try:
        return vlc.vegalite_to_svg(spec)
    except Exception as exc:  # noqa: BLE001
        raise DataFailure(code="spec_invalid", message=f"Chart render failed: {exc}") from exc


def render_chart_png(
    vega_lite: dict[str, Any],
    rows: list[list[Any]],
    columns: list[dict[str, Any]],
    *,
    theme: str = "light",
    width: int | None = None,
    scale: float | None = None,
) -> bytes:
    try:
        import vl_convert as vlc  # noqa: PLC0415
    except Exception as exc:  # noqa: BLE001
        raise DataFailure(code="engine_unavailable", message=f"Chart renderer unavailable: {exc}") from exc

    spec = _sized_spec(vega_lite, _row_objects(rows, columns), theme, width)
    try:
        return bytes(vlc.vegalite_to_png(spec, scale=float(scale or 1.0)))
    except Exception as exc:  # noqa: BLE001
        raise DataFailure(code="spec_invalid", message=f"Chart PNG render failed: {exc}") from exc
