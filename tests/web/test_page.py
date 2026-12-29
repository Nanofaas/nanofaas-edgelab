"""What the page's own files may contain; its look is checked in a browser."""

import re
from pathlib import Path

STATIC = Path(__file__).parents[2] / "src/edgelab/web/static"
INDEX = STATIC / "index.html"


def scripts():
    return "\n".join(path.read_text() for path in STATIC.glob("*.js"))


def test_the_page_never_builds_html_from_data():
    source = scripts()
    assert len(source) > 1000
    assert not re.search(
        r"innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(", source
    )


def test_the_page_needs_no_other_host():
    sources = (
        INDEX.read_text()
        + scripts()
        + "".join(path.read_text() for path in STATIC.glob("*.css"))
    )
    assert not re.search(r"https?://(?!www\.w3\.org)", sources)


def test_the_page_runs_under_its_own_policy():
    page = INDEX.read_text()
    assert '<script type="module" src="/static/app.js"></script>' in page
    assert not re.search(r"<script(?![^>]*src=)|\son\w+=", page)
