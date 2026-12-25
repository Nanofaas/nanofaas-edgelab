# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

EdgeLab runs the one-shot offloading experiments on NanoFaaS (distribution
`nanofaas-edgelab`, command `edgelab`, module `edgelab`). It was part of
[NanoLab](https://github.com/Nanofaas/nanolab), which it now uses as a library.

## Rules

- Import NanoLab only through `nanolab.api`; `.importlinter` checks it. `edgelab.web`
  only reads runs: it imports neither NanoLab nor what runs experiments.
- NanoLab is fixed by a commit in `[tool.uv.sources]`. To change it, edit the commit,
  run `uv lock` and commit both. When NanoLab's version changes, `nanolab==` in
  `dependencies` changes too.
- `sonata-engine` and `sonata-tasks` have the version that NanoLab pins.
- The `nanofaas.workbench` collection is pinned in two places that move together: the
  commit in `src/edgelab/assets/ansible/requirements.yml` and `SUPERVISOR_IMAGE` in
  `src/edgelab/workbench/install.py`.
- The NanoFaaS checkout given by `NANOFAAS_ROOT` is read-only. CI uses the revisions in
  the platform BOM at `NANOFAAS_PLATFORM_REV` (`.github/workflows/ci.yml`). Keep the
  runtime reference in `tests/one_shot/test_forecast_replay.py` aligned with it.

## Commands

```bash
uv sync --locked
uv run bash scripts/test-pure.sh                       # no NanoFaaS checkout needed
NANOFAAS_ROOT=... uv run pytest -m nanofaas --cov-append   # then the contracts and the coverage threshold
uv run pre-commit run --all-files                      # ruff, basedpyright, import contracts, bandit
```
