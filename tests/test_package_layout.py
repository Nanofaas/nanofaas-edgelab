"""What EdgeLab reads at run time ships inside its package."""

import tomllib
from importlib.metadata import version
from importlib.resources import files
from pathlib import Path


def test_runtime_assets_and_environment_example_ship_inside_package():
    assets = files("edgelab").joinpath("assets")
    for name in [
        "one-shot/profile-set.schema.json",
        "presets/scenarios/one-shot-heterogeneous-calibration.yaml",
        "presets/scenarios/one-shot-heterogeneous-qualification.yaml",
        "presets/scenarios/one-shot-heterogeneous-pilot.yaml",
        "one-shot/contracts/service-profile.schema.json",
        "presets/environments/multipass-one-shot.yaml.example",
    ]:
        assert assets.joinpath(name).is_file()


def test_an_experiment_names_the_exact_nanolab_it_runs_on():
    """An unrelated `nanolab` exists on PyPI: a range could install it."""
    document = tomllib.loads((Path(__file__).parents[1] / "pyproject.toml").read_text())
    assert f"nanolab=={version('nanolab')}" in document["project"]["dependencies"]
    assert len(document["tool"]["uv"]["sources"]["nanolab"]["rev"]) == 40
