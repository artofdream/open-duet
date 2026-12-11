"""Pydantic request/response models for the Data workspace HTTP API."""

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class DataChartSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["bar", "line", "area", "scatter", "histogram", "pie", "heatmap"]
    x: str = Field(min_length=1, max_length=200)
    y: str | None = Field(default=None, max_length=200)
    color: str | None = Field(default=None, max_length=200)
    agg: Literal["count", "sum", "avg", "min", "max", "median"] | None = None
    sort: Literal["x", "-x", "y", "-y"] | None = None
    limit: int | None = Field(default=None, ge=1, le=1000)
    stack: bool | None = None
    timeUnit: Literal["hour", "day", "week", "month", "quarter", "year"] | None = None
    bins: int | None = Field(default=None, ge=2, le=500)
    size: str | None = Field(default=None, max_length=200)


class DataPageSort(BaseModel):
    model_config = ConfigDict(extra="forbid")
    column: str = Field(min_length=1, max_length=300)
    direction: Literal["asc", "desc"]


class DataPageRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    table: str | None = Field(default=None, min_length=1, max_length=300)
    cardId: str | None = Field(default=None, pattern=r"^c_\d+$")
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=1024, ge=1, le=1024)
    sort: DataPageSort | None = None
    filter: str | None = Field(default=None, max_length=200)
    filterColumn: str | None = Field(default=None, min_length=1, max_length=300)


class DataRunRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sql: str = Field(min_length=1, max_length=100_000)
    cardId: str | None = Field(default=None, pattern=r"^c_\d+$")
    title: str | None = Field(default=None, max_length=200)
    chart: DataChartSpec | None = None
    vegaLite: dict[str, Any] | None = None
    live: bool | None = None


class DataCancelRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    cardId: str = Field(pattern=r"^c_\d+$")


class DataCardPatchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str | None = Field(default=None, min_length=1, max_length=200)
    pinned: bool | None = None


class DataExportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    cardId: str | None = Field(default=None, pattern=r"^c_\d+$")
    table: str | None = Field(default=None, min_length=1, max_length=300)
    format: Literal["csv", "parquet", "xlsx", "png", "svg"] = "csv"


class LegacyCsvImportPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    table_name: str = Field(min_length=1, max_length=64)
    csv_content: str = Field(min_length=1, max_length=10_000_000)
