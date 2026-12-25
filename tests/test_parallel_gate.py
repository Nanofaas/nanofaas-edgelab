"""The parallel test script runs every test and fails when any part does."""

import os
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).parents[1] / "scripts/test-pure.sh"


@pytest.mark.parametrize("fail", ["", "collection", "failure", "coverage"])
def test_parallel_gate_requires_every_test_and_its_coverage(tmp_path, fail):
    for name, script in {
        "pytest": """
if [[ "$*" == *--collect-only* ]]; then
    printf 'tests/a.py::test_%s\\n' 1 2 3 4 5 "with spaces"
    [[ "$FAIL" != collection ]]; exit
fi
for argument; do [[ "$argument" != @* ]] || part=${argument#@}; done
cat "$part" >> "ran-$(basename "$part")"
if grep -q test_5 "$part"; then
    [[ "$FAIL" != failure ]] || exit 1
    [[ "$FAIL" != coverage ]] || exit 0
fi
echo x > "$COVERAGE_FILE"
""",
        "coverage": 'echo "$1" > combined',
    }.items():
        tool = tmp_path / name
        tool.write_text("#!/usr/bin/env bash\n" + script)
        tool.chmod(0o700)
    result = subprocess.run(
        ["bash", SCRIPT],
        cwd=tmp_path,
        env={**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}", "FAIL": fail},
        check=False,
    )
    ran = [line for path in tmp_path.glob("ran-*") for line in path.open()]
    assert sorted(ran) == (
        []
        if fail == "collection"
        else [
            f"tests/a.py::test_{name}\n"
            for name in ("1", "2", "3", "4", "5", "with spaces")
        ]
    )
    assert (result.returncode == 0) == (not fail)
    assert (tmp_path / "combined").exists() == (not fail)
