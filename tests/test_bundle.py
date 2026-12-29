"""Bundles expand once, before the runtime acquires machines."""

import hashlib
import json
import sys
from pathlib import Path

import pytest

from edgelab import app
from edgelab.config.inputs import load_environment, load_scenario
from edgelab.one_shot.topology import validate_neighbor_graph
from edgelab.tasks.trace import experiment_trace
from edgelab.web.server import Experiments


def cli(monkeypatch, *args, code=0):
    monkeypatch.setattr(sys, "argv", ["edgelab", "bundle", *map(str, args)])
    with pytest.raises(SystemExit) as result:
        app.main()
    assert (result.value.code or 0) == code


@pytest.mark.parametrize(
    ("size", "layout", "peers"),
    [
        (5, "ring", {"edge-2", "edge-4"}),
        (10, "grid", {"edge-2", "edge-4"}),
        (3, "ring", {"edge-2"}),
        (7, "grid", {"edge-2", "edge-4"}),
    ],
)
def test_one_graph_drives_every_stage_and_preview(
    tmp_path, monkeypatch, size, layout, peers
):
    dest = tmp_path / "bundles" / "trial"
    cli(monkeypatch, "create", dest, "--vms", size, "--topology", layout)
    assert load_environment(dest / "environment.yaml").provider == "multipass"
    for stage in ("calibration", "qualification", "experiment"):
        scenario = load_scenario(dest / f"{stage}.yaml")
        settings = scenario.one_shot
        assert settings is not None
        assert scenario.workflow == f"one-shot-{stage}"
        assert len(settings.nodes) == size
        graph = validate_neighbor_graph(settings)
        assert len(graph) == size - 1
        assert set(graph["edge-1"]) == peers
        if stage == "qualification":
            assert settings.timing is not None
            assert all(set(c.rates) == set(graph) for c in settings.timing.matrix)
    trace = experiment_trace(
        settings, period=120, aliases={name: name for name in settings.functions}
    )
    assert len(trace.windows) == 2
    web = Experiments(dest.parent)
    [preview] = web.runs()
    assert preview["lifecycle"] == "preview"
    data = web.run(dest)
    assert len(data["nodes"]) == size
    assert set(data["peerGraph"]["edge-1"]) == peers
    assert data["windows"][1]["rates"]["edge-1"]["one-shot-workload-rust"] == 15
    assert data["plan"] is None


def test_custom_design_runs_only_on_creation(tmp_path, monkeypatch):
    recipe = tmp_path / "design.py"
    recipe.write_text("def configure(design):\n    design['nodes'][0]['cpus']=6\n")
    dest = tmp_path / "lab"
    cli(monkeypatch, "create", dest, "--vms", 8, "--configure", recipe)
    recipe.unlink()
    assert Experiments(tmp_path).run(dest)["nodes"][0]["cpus"] == 6
    spec = load_scenario(dest / "experiment.yaml").one_shot
    assert spec is not None
    assert spec.nodes[0].cpus == 6
    cli(monkeypatch, "create", dest, "--vms", 7, code=2)
    assert len(Experiments(tmp_path).run(dest)["nodes"]) == 8


def test_invalid_layout_never_writes_partial_bundle(tmp_path, monkeypatch):
    dest = tmp_path / "lab"
    cli(monkeypatch, "create", dest, "--vms", 2, code=2)
    recipe = tmp_path / "broken.py"
    for change in (
        "design['neighbors']['edge-1']=[]",
        "design['windows'][0]['rates'].pop('edge-1')",
    ):
        recipe.write_text("def configure(design):\n    " + change + "\n")
        cli(monkeypatch, "create", dest, "--vms", 5, "--configure", recipe, code=2)
        assert not dest.exists()


def test_stages_pin_only_the_outputs_from_this_run(tmp_path, monkeypatch):
    dest = tmp_path / "lab"
    cli(monkeypatch, "create", dest, "--vms", 5)
    from edgelab.commands import bundle

    runs = tmp_path / "runs"
    calls = []

    def execute(args):
        config = load_scenario(Path(args[0]))
        directory = Path(args[args.index("--run-dir") + 1])
        calls.append(config)
        directory.mkdir()
        if config.workflow == "one-shot-calibration":
            (directory / "profile.json").write_text("measured")
        elif config.workflow == "one-shot-qualification":
            (directory / "timing.json").write_text('{"qualified":true}')

    bundle.execute_bundle(dest, runs, display="none", execute=execute)
    assert [s.workflow for s in calls] == [
        "one-shot-calibration",
        "one-shot-qualification",
        "one-shot-experiment",
    ]
    for s in calls[1:]:
        assert s.one_shot.profile.sha256 == hashlib.sha256(b"measured").hexdigest()
    assert calls[-1].one_shot.qualification.path == runs / "qualification/timing.json"
    assert not (dest / "profile.json").exists()
    (dest / "experiment.yaml").write_text("changed")
    with pytest.raises(ValueError, match="changed"):
        bundle.execute_bundle(dest, tmp_path / "other", display="none", execute=execute)
    assert len(calls) == 3


def test_network_roles_and_tunnels_do_not_leak_connection_details(
    tmp_path, monkeypatch
):
    recipe = tmp_path / "lab.py"
    recipe.write_text("""
def configure(design):
    design["generator"]["id"] = "driver"
    design["environment"].update(
        sites={"east": {"ssh":"operator@hidden","address":"192.0.2.2",
                        "architecture":"arm64","tunnel":True}},
        placement={n["id"]:"east" for n in design["nodes"]},
        logging={"cpus":[0]})
""")
    dest = tmp_path / "lab"
    cli(monkeypatch, "create", dest, "--vms", 5, "--configure", recipe)
    site = load_environment(dest / "environment.yaml").sites["east"]
    assert site.tunnel
    data = Experiments(tmp_path).run(dest)
    assert data["network"]["generator"] == {
        "id": "driver",
        "kind": "generator",
        "location": "operator-host",
    }
    assert data["network"]["tunnels"] == ["east"]
    assert data["network"]["placement"]["cloud"] == "east"
    assert "operator@hidden" not in json.dumps(data)


def test_firewall_and_custom_resources_compensate_on_failure(tmp_path):
    from nanolab.api import call, resource_of
    from sonata_engine import Workflow

    from edgelab.bundles import Guest, Network

    events = []
    network = Network.model_validate(
        {
            "firewall": [
                {
                    "source": "edge-1",
                    "target": "edge-2",
                    "protocol": "tcp",
                    "port": 9999,
                    "action": "drop",
                }
            ]
        }
    )

    def record(argv):
        events.append(argv)

    guests = {
        key: Guest(key, "edge", ip, record)
        for key, ip in [("edge-1", "192.0.2.1"), ("edge-2", "192.0.2.2")]
    }

    def extension(ctx):
        assert ctx.nodes["edge-1"].host == "192.0.2.1"
        return [
            resource_of(
                "Tunnel",
                lambda _i: events.append("up"),
                lambda _i, _v: events.append("down"),
            )
        ]

    def fail(_inputs):
        raise RuntimeError("interrupted")

    work = Workflow("lab")
    work.add(
        call("Interrupt", fail), requires=network.attach(guests, tmp_path, extension)
    )
    with pytest.raises(RuntimeError, match="interrupted"):
        work.run()
    assert len(events) == 4
    install, opened, closed, release = events
    assert (opened, closed) == ("up", "down")
    assert "-I" in install and "192.0.2.1" in install and "9999" in install
    assert release == tuple("-D" if value == "-I" else value for value in install)


def test_reject_policy_outside_the_described_nodes(tmp_path, monkeypatch):
    recipe = tmp_path / "policy.py"
    recipe.write_text("""
def configure(design):
    design["firewall"]=[dict(source="edge-99",target="cloud",port=8080,action="drop")]
""")
    cli(
        monkeypatch,
        "create",
        tmp_path / "lab",
        "--vms",
        5,
        "--configure",
        recipe,
        code=2,
    )
    assert not (tmp_path / "lab").exists()


def test_a_bundle_rejects_a_changed_extension_before_creating_a_run(
    tmp_path, monkeypatch
):
    from edgelab.bundles.workflow import execute_bundle

    recipe = tmp_path / "network.py"
    recipe.write_text(
        "def configure(design): pass\ndef resources(context): return []\n"
    )
    folder = tmp_path / "design"
    cli(monkeypatch, "create", folder, "--vms", 5, "--configure", recipe)
    recipe.write_text("raise RuntimeError('must never import this')\n")
    for path in (None, recipe):
        with pytest.raises(ValueError, match=r"trusted|differs"):
            execute_bundle(
                folder,
                tmp_path / "output",
                display="none",
                execute=lambda _args: pytest.fail("unexpected launch"),
                resources=path,
            )
        assert not (tmp_path / "output").exists()


def test_a_failed_qualification_does_not_start_the_experiment(tmp_path, monkeypatch):
    from edgelab.bundles.workflow import execute_bundle

    def execute(args):
        directory = Path(args[args.index("--run-dir") + 1])
        directory.mkdir()
        (directory / "profile.json").write_text("{}")
        (directory / "timing.json").write_text('{"qualified":false}')

    folder = tmp_path / "design"
    cli(monkeypatch, "create", folder, "--vms", 5)
    with pytest.raises(ValueError, match="did not qualify"):
        execute_bundle(folder, tmp_path / "run", display="none", execute=execute)
    assert not (tmp_path / "run/experiment").exists()


def test_changed_profile_stops_before_experiment(tmp_path, monkeypatch):
    from edgelab.bundles.workflow import execute_bundle

    folder = tmp_path / "design"
    output = tmp_path / "run"
    cli(monkeypatch, "create", folder, "--vms", 5)

    def execute(args):
        directory = Path(args[args.index("--run-dir") + 1])
        assert directory.name != "experiment"
        directory.mkdir()
        profile = output / "calibration/profile.json"
        if directory.name == "calibration":
            profile.write_text("measured")
        else:
            profile.write_text("replaced")
            (directory / "timing.json").write_text('{"qualified":true}')

    with pytest.raises(ValueError, match="profile changed"):
        execute_bundle(folder, output, display="none", execute=execute)
    assert not (output / "experiment.yaml").exists()


def test_firewall_depends_on_both_guests_and_is_always_removed(tmp_path):
    from nanolab.api import resource_of

    from edgelab.bundles import Guest, Network

    guests = {
        key: Guest(
            key,
            "edge",
            ip,
            lambda _args: None,
            lifetime=resource_of(key, lambda _: None, lambda *_: None),
        )
        for key, ip in [("a", "192.0.2.1"), ("b", "192.0.2.2")]
    }
    policy = Network.model_validate(
        {"firewall": [{"source": "a", "target": "b", "port": 9999, "action": "drop"}]}
    )
    [rule] = policy.attach(guests, tmp_path)
    assert rule.requires == (guests["a"].lifetime, guests["b"].lifetime)
    assert rule.always_release


def test_plan_requires_extension_before_building_workflow(tmp_path, monkeypatch):
    from edgelab.commands import run

    recipe = tmp_path / "network.py"
    recipe.write_text(
        "def configure(design): pass\ndef resources(context): return []\n"
    )
    folder = tmp_path / "design"
    cli(monkeypatch, "create", folder, "--vms", 5, "--configure", recipe)
    _, options = run._parse(
        "plan",
        [
            str(folder / "calibration.yaml"),
            "--environment",
            str(folder / "environment.yaml"),
        ],
    )
    monkeypatch.setattr(
        run, "build_workflow", lambda *_a, **_kw: pytest.fail("late check")
    )
    with pytest.raises(ValueError, match="--resources"):
        run._build(options, tmp_path)
