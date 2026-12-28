#!/usr/bin/env python3
"""Refresh the in-app copy of the docs (frontend/lib/docs-data.ts) from docs/*.md.

Only each article's `content` is rewritten; titles, summaries and categories are
edited in that file. An article without a matching docs file is left alone.
"""
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BUNDLE = ROOT / "frontend/lib/docs-data.ts"


def main() -> None:
    docs = {path.stem.lower().replace("-", "_"): path for path in (ROOT / "docs").glob("*.md")}
    text = BUNDLE.read_text(encoding="utf-8")
    decoder = json.JSONDecoder()
    changed = []
    # From the end, so earlier positions stay valid.
    for match in reversed(list(re.finditer(r'"content": ', text))):
        old, end = decoder.raw_decode(text, match.end())
        slug = re.findall(r'"slug": "([^"]+)"', text[: match.start()])[-1]
        path = docs.get(slug.replace("-", "_"))
        if path is None:
            continue
        new = path.read_text(encoding="utf-8")
        if new != old:
            text = text[: match.end()] + json.dumps(new, ensure_ascii=False) + text[end:]
            changed.append(slug)
    BUNDLE.write_text(text, encoding="utf-8")
    print("updated:", ", ".join(reversed(changed)) or "nothing")


if __name__ == "__main__":
    main()
