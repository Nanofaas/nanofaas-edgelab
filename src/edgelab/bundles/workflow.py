"""Expand a trusted design once and run its three regular EdgeLab workflows."""

import hashlib
import json
import math
import runpy
from collections.abc import Callable
from pathlib import Path

import yaml

from edgelab.config import OneShotEnvironment, OneShotScenario
from edgelab.config.inputs import presets_root
from edgelab.one_shot.topology import validate_neighbor_graph
from edgelab.tasks.trace import experiment_trace

STAGES = ("calibration", "qualification", "experiment")
INDEX = "edgelab-bundle.json"


def _graph(edges: list[str], topology: str) -> dict[str, list[str]]:
    """Make an undirected ring or a rectangular grid with a partial last row."""
    width = math.ceil(math.sqrt(len(edges)))
    graph = {edge: set() for edge in edges}
    for i, edge in enumerate(edges):
        previous = (
            [i - 1]
            if topology == "ring"
            else [j for j in (i - width, i - 1 if i % width else -1) if j >= 0]
        )
        for j in previous:
            other = edges[j]
            graph[edge].add(other)
            graph[other].add(edge)
    return {edge: sorted(peers) for edge, peers in graph.items()}


def create_bundle(
    directory: Path, vms: int, topology: str, configure: Path | None
) -> None:
    """Check all stages before publishing a new directory."""
    if topology not in ("ring", "grid"):
        raise ValueError("unknown topology")
    if vms < 3:
        raise ValueError("use at least two edges and a cloud")
    if directory.exists():
        raise ValueError(f"{directory} already exists")
    presets = presets_root()
    stages = {
        stage: yaml.safe_load(
            (presets / "scenarios" / f"one-shot-{stage}.yaml").read_text()
        )
        for stage in STAGES
    }
    template = stages["calibration"]["oneShot"]
    edges = [f"edge-{i}" for i in range(1, vms)]
    function = next(iter(template["functions"]))
    design = {
        "generator": {
            "id": "loadgen",
            "kind": "generator",
            "location": "operator-host",
        },
        "firewall": [],
        "nodes": [dict(template["nodes"][0], id=edge) for edge in edges]
        + [template["nodes"][-1]],
        "neighbors": _graph(edges, topology),
        "functions": template["functions"],
        "windows": [
            {"id": "balanced", "rates": {edge: {function: 4} for edge in edges}},
            {
                "id": "hotspot",
                "rates": {
                    edge: {function: 15 if edge == edges[0] else 1} for edge in edges
                },
            },
        ],
        "environment": yaml.safe_load(
            (presets / "environments" / "multipass-one-shot.yaml.example").read_text()
        ),
    }
    keys = set(design)
    extension_digest = None
    if configure is not None:
        source = runpy.run_path(str(configure))
        if "resources" in source:
            if not callable(source["resources"]):
                raise ValueError("resources must be a function")
            extension_digest = _reference(configure)["sha256"]
        hook = source.get("configure")
        if not callable(hook):
            raise ValueError("the Python file must define configure(design)")
        hook(design)
    if set(design) != keys or len(design["nodes"]) != vms:
        raise ValueError("keep the design fields and requested VM count")
    environment = design.pop("environment")
    if "network" in environment:
        raise ValueError("use the generator and firewall fields on the design")
    environment["network"] = {
        "generator": design.pop("generator"),
        "firewall": design.pop("firewall"),
        "extensionSha256": extension_digest,
    }
    env = OneShotEnvironment.model_validate(environment)
    env.network.check({n["id"] for n in design["nodes"]}, env.placement)
    if env.provider != "multipass":
        raise ValueError("a Multipass environment is required")
    windows = design.pop("windows")
    stages["experiment"]["oneShot"]["experiment"]["windows"] = windows
    timing = stages["qualification"]["oneShot"]["timing"]
    timing["matrix"] = [
        {k: v for k, v in window.items() if k != "epochs"} for window in windows
    ]
    for stage, doc in stages.items():
        doc["oneShot"].update(design)
        doc["functions"] = list(design["functions"])
        settings = OneShotScenario.model_validate(doc).one_shot
        if settings is None:
            raise ValueError("missing oneShot settings")
        graph = validate_neighbor_graph(settings)
        if max(map(len, graph.values())) > timing["protocol"]["maxPeers"]:
            raise ValueError("too many neighbors for the protocol")
        if stage == "experiment":
            for period in timing["periodCandidatesSeconds"]:
                experiment_trace(
                    settings,
                    period=period,
                    aliases={key: key for key in doc["functions"]},
                )

    files = {
        f"{name}.yaml": yaml.safe_dump(data, sort_keys=False).encode()
        for name, data in {**stages, "environment": environment}.items()
    }
    index = {
        "network": env.public_network(),
        "nodes": design["nodes"],
        "peerGraph": design["neighbors"],
        "windows": windows,
        "sha256": {
            name: hashlib.sha256(data).hexdigest() for name, data in files.items()
        },
    }
    directory.mkdir(parents=True)
    for name, data in files.items():
        (directory / name).write_bytes(data)
    (directory / INDEX).write_text(json.dumps(index, indent=2) + "\n")


def _reference(path: Path) -> dict[str, str]:
    return {
        "path": str(path.resolve()),
        "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
    }


def execute_bundle(
    directory: Path,
    output: Path,
    *,
    display: str,
    execute: Callable[[list[str]], None],
    resources: Path | None = None,
) -> None:
    """Snapshot the YAML and bind only artifacts produced by this invocation."""
    expected = json.loads((directory / INDEX).read_text())["sha256"]
    files = {}
    for name in (*STAGES, "environment"):
        file = f"{name}.yaml"
        data = (directory / file).read_bytes()
        if hashlib.sha256(data).hexdigest() != expected[file]:
            raise ValueError(f"{file} changed, regenerate the bundle")
        files[name] = yaml.safe_load(data)
    network = OneShotEnvironment.model_validate(files["environment"]).network
    if network.extension_sha256 and resources is None:
        raise ValueError("pass --resources with the trusted Python definition")
    if resources and _reference(resources)["sha256"] != network.extension_sha256:
        raise ValueError("resource definition differs from the original bundle")
    output.mkdir(parents=True)
    environment = output / "environment.yaml"
    environment.write_text(yaml.safe_dump(files["environment"]))
    profile = None
    for stage in STAGES:
        doc = files[stage]
        if stage != "calibration":
            current = _reference(output / "calibration/profile.json")
            if profile is not None and current != profile:
                raise ValueError("calibration profile changed during qualification")
            profile = current
            doc["oneShot"]["profile"] = profile
        if stage == "experiment":
            timing = output / "qualification/timing.json"
            if json.loads(timing.read_bytes()).get("qualified") is not True:
                raise ValueError("timing did not qualify")
            doc["oneShot"]["qualification"] = _reference(timing)
        scenario = output / f"{stage}.yaml"
        scenario.write_text(yaml.safe_dump(doc, sort_keys=False))
        execute(
            [
                str(scenario),
                *(["--resources", str(resources)] if resources else []),
                "--environment",
                str(environment),
                "--run-dir",
                str(output / stage),
                "--display",
                display,
            ]
        )
