"""What the person pointed at on their own screen (Point and ask).

Sent with a message as one optional `screen_pick`. Every string except the kind, the picture's attachment id and the
note is another app's own word: it reaches the engine only inside an untrusted block (app/services/screen_pick.py).
Places are display points counted from the top left of the display the person shared.
"""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

LIMITS = {
    "app": 80,
    "bundle_id": 200,
    "window": 200,
    "role": 40,
    "text": 200,
    "label": 200,
    # Points of a trail after simplifying.
    "path": 64,
    # Display points either way; larger is not a real screen.
    "coordinate": 100_000,
    # A trail's own time, in milliseconds.
    "duration": 600_000,
    "said": 4_000,
    "said_words": 600,
    "word": 64,
    "marks": 8,
    "note": 1_000,
}

Coordinate = Annotated[float, Field(ge=-LIMITS["coordinate"], le=LIMITS["coordinate"], allow_inf_nan=False)]
Size = Annotated[float, Field(ge=0, le=LIMITS["coordinate"], allow_inf_nan=False)]
Millis = Annotated[int, Field(ge=-LIMITS["duration"], le=LIMITS["duration"])]
PathIndex = Annotated[int, Field(ge=0, lt=LIMITS["path"])]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Rect(_Strict):
    x: Coordinate
    y: Coordinate
    width: Size
    height: Size


class Element(_Strict):
    """A part of the other app's window found at the point."""

    role: str | None = Field(default=None, max_length=LIMITS["role"] * 2)
    subrole: str | None = Field(default=None, max_length=LIMITS["role"] * 2)
    title: str | None = Field(default=None, max_length=LIMITS["text"] * 2)
    description: str | None = Field(default=None, max_length=LIMITS["text"] * 2)
    # Never kept for a typed field or a password field (app/services/screen_pick.py).
    value: str | None = Field(default=None, max_length=LIMITS["text"] * 2)
    rect: Rect


class AppRef(_Strict):
    name: str = Field(max_length=LIMITS["app"] * 2)
    bundle_id: str | None = Field(default=None, max_length=LIMITS["bundle_id"] * 2)


class Display(_Strict):
    width: Size
    height: Size


class Point(_Strict):
    x: Coordinate
    y: Coordinate


class Said(_Strict):
    """What the person said while pointing, heard on this computer by a local model.

    Each word is `[word, start ms, end ms, path point]` on the trail's clock, the path point being the index drawn
    when it was said (null for a spot, or a word said after the gesture). Each mark is a pointing word ("this",
    "here") and the stretch of the path, by index, that it names."""

    text: str = Field(min_length=1, max_length=LIMITS["said"] * 2)
    words: list[tuple[Annotated[str, Field(min_length=1, max_length=LIMITS["word"] * 2)], Millis, Millis, PathIndex | None]] = Field(
        default_factory=list, max_length=LIMITS["said_words"]
    )
    marks: list[
        tuple[
            Annotated[str, Field(min_length=1, max_length=LIMITS["word"] * 2)],
            Literal["source", "destination", "target", "reference"],
            PathIndex,
            PathIndex,
        ]
    ] = Field(default_factory=list, max_length=LIMITS["marks"])


class ScreenPick(_Strict):
    kind: Literal["screen"] = "screen"
    # spot: a click without moving; trail: the pointer moved while held, and `path` is the line it drew.
    what: Literal["spot", "trail"]
    # What was shared: a whole display, one window, or a browser tab. Absent when the sender cannot tell.
    surface: Literal["monitor", "window", "browser"] | None = None
    app: AppRef | None = None
    window_title: str | None = Field(default=None, max_length=LIMITS["window"] * 2)
    display: Display
    # Where the pointer was let go.
    point: Point
    # A trail: its simplified points `[x, y, ms since it started]`.
    path: Annotated[list[tuple[Coordinate, Coordinate, Annotated[int, Field(ge=0, le=LIMITS["duration"])]]], Field(min_length=2, max_length=LIMITS["path"])] | None = None
    # The element where the gesture ended, and where a trail began when that is another one.
    element: Element | None = None
    start_element: Element | None = None
    # The attachment id of the picture sent with the same message: the display with the gesture drawn on it.
    picture: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}$")
    # What the person wrote about this pick; typed by them, so not part of the untrusted block.
    note: str | None = Field(default=None, max_length=LIMITS["note"])
    said: Said | None = None

    @model_validator(mode="after")
    def _trail_has_path(self) -> "ScreenPick":
        if (self.what == "trail") != (self.path is not None):
            raise ValueError("a trail needs a path, and a spot has none")
        return self
